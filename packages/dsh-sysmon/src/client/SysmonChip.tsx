/**
 * The sysmon surface, seated in three places: the composer row's trailing
 * seat (primary — the four read-outs at the right end of the row below the
 * composer card, after the context meter), the session header's utilities
 * (the glance wall clock, left of the open-in-app control), and the
 * always-rendered conversation-header leading cell (fallback, covering the
 * no-session, blank-session, and single-View states the composer row never
 * mounts for). The shared body polls the host route `api/sysmon/samples`
 * once per second while the tab is visible, reddens any CPU/memory/disk
 * metric the host marks as warned (sustained-streak at threshold — the net
 * reading never reddens: its failure count left the display on 2026-10-28),
 * and shows disk throughput, memory absolutes, and the probe round-trip line
 * in its tooltip. The seats coordinate through {@link ./presence.ts} so
 * exactly one chip paints at a time.
 *
 * The wall clock (`WED MM-DD HH:MM`, 2026-10-29 ruling: fullscreen work hides
 * the OS taskbar clock; weekday prefix 2026-12-09 ask `q34-clock`) splits out
 * of the chip body into its own component with its own 1s timer rather than
 * the payload: open Sessions read it from the header utilities, and the
 * fallback copy carries it where no utilities row renders, so a dead host
 * never stops time. Seconds live on the hover face only.
 *
 * Tooltip stability: the payload ticks every second, and mutating a native
 * `title` attribute under the pointer dismisses the browser tooltip (the
 * flicker users saw). The chip therefore rides a controlled {@link Tooltip}
 * (`side="top"` so the dock copy's bubble never flips up over the chip it
 * describes), fed by the same frozen snapshot: while hovered the label is
 * not written, and leaving resumes the live title on the next payload.
 *
 * Degradation contract (mirrors UsageGlance): a 404 means the host half is
 * off or disabled and the read-outs hide themselves entirely — the clock is
 * not payload-fed, so it keeps walking (the 2026-10-29 always-visible ruling
 * outranks the old die-with-the-chip cost); a transport failure keeps the
 * last snapshot and retries on the next tick; before the first response
 * every value reads `—`.
 *
 * Freshness (freshness-pill-1201): the browser records when the last sample
 * ARRIVED (`lastAt`, client clock — never the host's `payload.at`), and a
 * 1s ticker re-evaluates the age even while every fetch is failing, because
 * a stalled host is itself the signal. Past {@link STALE_MS} the chip grays
 * out and an age suffix (`5s前`) names the lag, so a frozen reading can
 * never pose as live (2026-12-01 paging storm: Available read 280MB/1.7%
 * while the panel still showed 「20% 可用」). Fail-open: no arrival time or
 * an unreadable clock keeps the current display untouched.
 * @module dsh-sysmon/client/SysmonChip
 */

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
// Type-only: pulls the ui-conversation SlotMap merge (the header holes).
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { clampBusy, formatMBps } from '../core/sample.ts'
import { formatNetValue } from '../core/net.ts'
import type { SysmonNet, SysmonPayload } from '../core/types.ts'
import { beginPrimary, primaryMounted, subscribePrimary } from './presence.ts'
import type { SysmonKey } from './locales.ts'
import css from './sysmon.module.css'

/** Poll cadence: matches the host's 1s sampling tick. */
const POLL_MS = 1_000

/** Request ceiling: a stalled host must not pile up chip fetches. */
const FETCH_TIMEOUT_MS = 3_000

/** Hover delay before any sysmon bubble paints (matches the event-loop pill). */
const TOOLTIP_DELAY_MS = 500

/**
 * Freshness threshold (freshness-pill-1201): no fresh sample for longer than
 * this and the chip goes gray with an age suffix. The judgment is strictly
 * CLIENT-side — age of the last arrival on this browser's clock — because a
 * stalled host is itself the signal; trusting the host's own timestamp would
 * let a frozen reading pose as live.
 */
const STALE_MS = 3_000

/** The no-reading placeholder every metric falls back to. */
const dash = '—'

/** Full props of every sysmon seat occupant (chip copies and the clock). */
export type SysmonChipProps = PropsLocale<'sysmon'>

/** Zero-pad a clock field to two digits (module scope: oxlint consistent-function-scoping — both formatters share it verbatim). */
function pad(value: number): string {
  return String(value).padStart(2, '0')
}

/** Format a local `HH:MM:SS` clock string for the refresh stamp. */
function formatClock(at: number): string {
  const date = new Date(at)
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/**
 * Weekday abbreviations as a **fixed English three-letter array**
 * (2026-12-09 ask `q34-clock`): the cell is a glance clock, so every locale
 * shows the same `WED` form. `toLocaleDateString` would follow the system
 * language and make the cell's width locale-dependent; a hardcoded English
 * array degrades to English by construction and needs no locale key, so
 * non-English locales ride the same string (the ask's「其他语言走降级流程」).
 */
const WEEKDAYS = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'] as const

/**
 * Format the local wall clock as `WED MM-DD HH:MM` for the trailing clock cell.
 * Deliberately minute-precision (2026-10-29 ask, format ruling): the cell is a
 * glance replacement for the OS taskbar clock, so seconds would only add
 * per-second motion to a value nobody reads. Seconds moved to the hover face
 * (2026-12-09 ask `q34-clock`) — read on demand, never painted at rest.
 * @param at - epoch milliseconds (local timezone, matching the OS clock).
 * @returns the `WED MM-DD HH:MM` string.
 */
export function formatDayTime(at: number): string {
  const date = new Date(at)
  return `${WEEKDAYS[date.getDay()]} ${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/**
 * The hover face of both clock seats: `HH:MM:SS`, resolved while the bubble is
 * visible (2026-12-09 ask `q34-clock`). The body keeps its minute-precision
 * no-motion ruling (2026-10-29), so the seconds a reader asks for never cost
 * anybody a per-second repaint at rest.
 * @returns the `HH:MM:SS` string read at hover time.
 */
function clockHoverLabel(): string {
  return formatClock(Date.now())
}

/**
 * A 1 s re-render that runs **only while a seat is hovered**. The bubble
 * resolves its label on render, so without this the `HH:MM:SS` a reader is
 * looking at would freeze at hover-open and lie about the current second.
 * The tick starts and stops with the hover, so the body's minute-precision
 * face (2026-10-29) is untouched and a resting seat never repaints.
 * @returns Mouse handlers to chain onto the tooltip anchor.
 */
function useHoverSeconds(): { onMouseEnter: () => void; onMouseLeave: () => void } {
  const [hovering, setHovering] = useState(false)
  const [, setSecond] = useState(0)
  useEffect(() => {
    if (!hovering) return
    const timer = window.setInterval(() => { setSecond(value => value + 1) }, 1000)
    return () => { window.clearInterval(timer) }
  }, [hovering])
  // `onMouseEnter`/`onMouseLeave`, not the pointer pair: the Tooltip this
  // rides chains the anchor's OWN mouse handlers ahead of its own, and the
  // installed `0.2.1-rc.3` build injects the mouse pair.
  return {
    onMouseEnter: () => { setHovering(true) },
    onMouseLeave: () => { setHovering(false) },
  }
}

/**
 * The wall-clock tick (2026-10-29 ruling: fullscreen work hides the OS
 * taskbar clock). Its own 1s timer, never the payload: a transport failure
 * stops payload updates, and a frozen clock is worse than none — it lies.
 * The state holds the minute-precision string, so the per-second tick that
 * finds the minute unchanged bails out of the render (Object.is) and the
 * cell only repaints when it actually reads differently. Paused while the
 * tab is hidden and re-synced on return so a backgrounded tab never paints
 * a stale minute.
 * @returns the current `WED MM-DD HH:MM` string, re-rendering on minute
 *   changes.
 */
function useDayTime(): string {
  const [dayTime, setDayTime] = useState(() => formatDayTime(Date.now()))
  useEffect(() => {
    const tick = (): void => { setDayTime(formatDayTime(Date.now())) }
    const timer = window.setInterval(() => {
      if (window.document.visibilityState === 'visible') tick()
    }, POLL_MS)
    const onVisibility = (): void => {
      if (window.document.visibilityState === 'visible') tick()
    }
    window.document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.clearInterval(timer)
      window.document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [])
  return dayTime
}

/**
 * The in-chip wall-clock cell (the fallback copy's trailing cell): no key
 * label — `WED MM-DD HH:MM` reads unambiguously and the cell keeps its width
 * when the container query strips the unit labels at narrow row widths.
 * @returns the trailing metric cell.
 */
function ClockCell() {
  const dayTime = useDayTime()
  const hover = useHoverSeconds()
  return (
    <span className={css.metric}>
      {/* Seconds ride the hover (2026-12-09 ask `q34-clock`): nested under the
          chip's own tooltip, so the suppression channel withdraws the chip's
          bubble while this one is up — never two bubbles at once. */}
      <Tooltip label={clockHoverLabel} side="bottom" delayMs={TOOLTIP_DELAY_MS} portal>
        <span className={css.v} onMouseEnter={hover.onMouseEnter} onMouseLeave={hover.onMouseLeave}>{dayTime}</span>
      </Tooltip>
    </span>
  )
}

/** Format whole gigabytes with one decimal for the tooltip read-outs. */
export function formatGB(bytes: number): string {
  return (bytes / 1_073_741_824).toFixed(1)
}

/**
 * Build the multi-line tooltip: header, disk throughput, memory absolutes,
 * the network reading (probe round trip only — the 10-minute failure count
 * left the display on 2026-10-28) with its honest measurement note, refresh
 * clock. Disk detail is omitted while the disk fields are null; the net
 * lines appear only when the host serves the network reading, falling back
 * to the idle notice when the window holds no fresh probe round.
 * @param payload - the last successful host document.
 * @param t - the namespace translator.
 * @returns the title string.
 */
export function chipTitle(payload: SysmonPayload | null, t: (key: SysmonKey) => string): string {
  if (payload === null || payload.latest === null) return t('chip.title')
  const { latest, net } = payload
  const lines = [t('chip.title')]
  if (latest.diskRead !== null && latest.diskWrite !== null) {
    lines.push(t('chip.diskDetail')
      .replace('{read}', formatMBps(latest.diskRead))
      .replace('{write}', formatMBps(latest.diskWrite)))
  }
  lines.push(t('chip.memDetail')
    .replace('{used}', formatGB(latest.memUsedBytes))
    .replace('{total}', formatGB(latest.memTotalBytes))
    .replace('{avail}', formatGB(latest.memTotalBytes - latest.memUsedBytes)))
  // net is absent while a pre-v4 host serves this client: the restart window
  // between bundle build and host reload. Omit the line, keep the render alive.
  if (net !== undefined) {
    lines.push(netLine(net, t))
    // Judge source 2026-10-28 (ask `net-quality-semantics`, A-case): the
    // tooltip must state what the number measures — a bare ICMP round trip
    // to the fixed reference target — so it is never read as a handshake or
    // end-to-end request time.
    if ((net.rttMs ?? null) !== null && (net.probe ?? null) !== null) {
      lines.push(t('chip.netPath').replace('{target}', net.probe as string))
    }
  }
  lines.push(t('chip.stamp').replace('{t}', formatClock(payload.at)))
  return lines.join('\n')
}

/**
 * The tooltip's network line: the idle notice when the window holds no fresh
 * probe round, otherwise the probe round trip alone. The windowed failure
 * count and the route label are deliberately absent — judge source 2026-10-28
 * display ruling ("彻底撤"): a ten-minute window cannot show the present
 * state, so no failure number appears anywhere in the display. `?? null`
 * tolerates a pre-A-case host that serves no `rttMs` (renders the dash
 * instead of `NaN`).
 * @param net - the network reading.
 * @param t - the namespace translator.
 * @returns one tooltip line.
 */
export function netLine(net: SysmonNet, t: (key: SysmonKey) => string): string {
  const rtt = net.rttMs ?? null
  if (rtt === null) return t('chip.netIdle')
  return t('chip.netDetail').replace('{rtt}', `${String(Math.round(rtt))}ms`)
}

/** Which seat a chip copy paints: the dock copy sheds the pill fill, the header fallback keeps it. */
type SysmonSeat = 'dock' | 'header'

/** Full props of the shared chip body. */
interface SysmonBodyProps extends SysmonChipProps {
  /** Seat styling: the composer-dock copy drops the pill fill for the row's quiet reading style. */
  seat: SysmonSeat
  /** Whether the wall-clock cell rides this copy (the fallback's, since open Sessions read the clock from the header utilities). */
  clock: boolean
}

/**
 * The shared chip body: polls the host route and renders the four read-outs
 * (CPU, memory, disk, probe round trip). Both seats render this component;
 * seat coordination happens in the wrappers. The wall clock is a separate
 * cell only the fallback copy carries (the utilities own it for open
 * Sessions) — see {@link useDayTime}.
 * @param props - the shell's locale translator, the seat styling, and
 *   whether the clock cell rides this copy.
 * @returns the chip span, the standalone fallback clock while the host
 *   route 404s, or null when the host is off and no clock applies.
 */
function SysmonBody({ t, seat, clock }: SysmonBodyProps) {
  const [payload, setPayload] = useState<SysmonPayload | null>(null)
  const [hostOff, setHostOff] = useState(false)
  // Freshness (freshness-pill-1201): when the last sample ARRIVED (client
  // clock) plus a once-per-second "now" so the age re-evaluates even while
  // every fetch is failing — a stalled host produces no payload, so without
  // the ticker nothing would ever re-render the gray face.
  const [lastAt, setLastAt] = useState<number | null>(null)
  const [now, setNow] = useState(() => Date.now())

  // Freeze the native title while hovered (2026-10-28 flicker fix): the
  // payload re-renders the chip every second, and rewriting `title` under the
  // pointer dismisses the browser tooltip, so it blinked once per second and
  // never stayed readable. While hovered the snapshot below is not written;
  // leave resumes the live title from the latest payload. (Hooks live above
  // the 404 early-return — hook order must not depend on hostOff.)
  const [title, setTitle] = useState(() => chipTitle(null, t))
  const hoveredRef = useRef(false)
  const liveTitle = chipTitle(payload, t)
  useEffect(() => {
    if (!hoveredRef.current) setTitle(liveTitle)
  }, [liveTitle])

  useEffect(() => {
    let alive = true
    let seq = 0
    const load = async (): Promise<void> => {
      const mine = ++seq
      try {
        // Document-relative: the GUI serves under <base href="./"> (issue #1707).
        const response = await fetch('api/sysmon/samples', {
          headers: { accept: 'application/json' },
          cache: 'no-store',
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        })
        if (response.status === 404) {
          if (alive && mine === seq) setHostOff(true)
          return
        }
        if (!response.ok) throw new Error('sysmon ' + String(response.status))
        const doc = await response.json() as SysmonPayload
        if (!alive || mine !== seq) return
        setPayload(doc)
        // Arrival time on THIS browser's clock — never payload.at (host): the
        // freshness judgment must fail exactly when the host stops answering.
        setLastAt(Date.now())
        setHostOff(false)
      } catch {
        // Keep the last snapshot; the next tick retries. lastAt stays put, so
        // the age keeps growing and the chip grays out on its own.
      }
    }
    const tick = (): void => {
      if (window.document.visibilityState !== 'visible') return
      setNow(Date.now())
      void load()
    }
    void load()
    const timer = window.setInterval(tick, POLL_MS)
    const onVisibility = (): void => { tick() }
    window.document.addEventListener('visibilitychange', onVisibility)
    return () => {
      alive = false
      window.clearInterval(timer)
      window.document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [])

  // Clock tick lives in useDayTime above: its own 1s timer, never the
  // payload, so a dead host never stops time.

  if (hostOff) {
    // Host off (route 404): the read-outs hide with it, but the fallback
    // copy still owes its states a clock — time is not payload-fed.
    return clock ? <SysmonClock t={t} /> : null
  }

  const latest = payload?.latest ?? null
  const warn = payload?.warn
  const cpu = latest?.cpu
  const mem = latest?.mem
  const disk = latest?.diskBusy
  const net = payload?.net ?? null
  // Freshness judgment (freshness-pill-1201), fail-open: only a PROVEN stale
  // read (arrival time present, clock finite, age past STALE_MS) goes gray —
  // no arrival time yet or an unreadable clock keeps the current display.
  const ageMs = lastAt === null ? null : now - lastAt
  const staleSec = ageMs !== null && Number.isFinite(ageMs) && ageMs > STALE_MS
    ? Math.round(ageMs / 1_000)
    : null
  const stale = staleSec !== null
  // The net key is absent from data-warn by design: its red state left the
  // display with the failure count (2026-10-28 ruling). The host payload may
  // still carry net.warn — the chip just does not paint it.
  const warnAttr = warn === undefined
    ? undefined
    : ([warn.cpu && 'cpu', warn.mem && 'mem', warn.disk && 'disk'].filter(Boolean) as string[]).join(' ') || undefined

  return (
    // Controlled bubble instead of a native `title` (2026-12-09 row C): the
    // dock copy sits at the bottom of the viewport, where the browser flips
    // its native tooltip UP over the chip it describes. `side="top"` places
    // the bubble above the anchor with a gap (`placeTooltip` never lets it
    // cover the anchor), and `portal` escapes the composer row's stacking
    // context so the bubble is not clipped or buried by it. The label is the
    // frozen snapshot — a controlled bubble never blinks, and the freeze keeps
    // the 2026-10-28 "don't rewrite under the pointer" contract honest.
    <Tooltip label={title} side="top" delayMs={TOOLTIP_DELAY_MS} portal>
      <span
        className={`${css.chip}${seat === 'dock' ? ` ${css.chipDock}` : ''}${stale ? ` ${css.chipStale}` : ''}`}
        data-dsh-plugin="sysmon"
        data-dsh-part="chip"
        data-warn={warnAttr}
        data-stale={stale ? 'true' : undefined}
        aria-label={t('chip.aria')}
        onMouseEnter={() => { hoveredRef.current = true }}
        onMouseLeave={() => {
          hoveredRef.current = false
          setTitle(chipTitle(payload, t))
        }}
      >
        <span className={css.metric}>
          <span className={css.k}>{t('chip.cpu')}</span>
          <span className={warn?.cpu ? `${css.v} ${css.vWarn}` : css.v}>{cpu == null ? dash : `${String(Math.round(cpu))}%`}</span>
        </span>
        <span className={css.sep} aria-hidden="true" />
        <span className={css.metric}>
          <span className={css.k}>{t('chip.mem')}</span>
          <span className={warn?.mem ? `${css.v} ${css.vWarn}` : css.v}>{mem == null ? dash : `${String(Math.round(mem))}%`}</span>
        </span>
        <span className={css.sep} aria-hidden="true" />
        <span className={css.metric}>
          <span className={css.k}>{t('chip.disk')}</span>
          <span className={warn?.disk ? `${css.v} ${css.vWarn}` : css.v}>{disk == null ? dash : `${String(clampBusy(disk))}%`}</span>
        </span>
        <span className={css.sep} aria-hidden="true" />
        <span className={`${css.metric} ${css.metricNet}`}>
          <span className={css.k}>{t('chip.net')}</span>
          {/* Never warns: the net red state left the display with the failure
              count (2026-10-28 ruling); only the probe round trip renders. */}
          <span className={css.v}>{net === null ? dash : formatNetValue(net)}</span>
        </span>
        {/* Freshness suffix (freshness-pill-1201): names the lag only when the
            face is already gray — the number is the proof, the gray is the
            verdict. Absent while fresh, so a healthy chip renders byte-identical
            to before. */}
        {stale ? (
          <>
            <span className={css.sep} aria-hidden="true" />
            <span className={css.staleAge}>{t('chip.staleAge').replace('{n}', String(staleSec))}</span>
          </>
        ) : null}
        {clock ? (
          <>
            <span className={css.sep} aria-hidden="true" />
            {/* Trailing wall clock (2026-10-29 ruling): the F11-fullscreen work
                mode hides the OS taskbar, so the glance clock lives here. No key
                label — `WED MM-DD HH:MM` reads unambiguously and the cell keeps its
                width when the container query strips the unit labels at narrow
                row widths. Open Sessions read the clock from the header
                utilities instead; this cell is the fallback copy's. */}
            <ClockCell />
          </>
        ) : null}
      </span>
    </Tooltip>
  )
}

/**
 * Primary seat occupant: the composer row's trailing seat, at the right end
 * of the row below the composer card (after the context meter). Reports its
 * mount from a layout effect so the fallback seat yields before paint, never
 * after. Carries no clock cell — the header utilities own the wall clock
 * while a Session's title row renders.
 * @param props - the shell's locale translator.
 * @returns the chip body.
 */
export function SysmonChip(props: SysmonChipProps) {
  useLayoutEffect(() => beginPrimary(), [])
  return <SysmonBody {...props} seat="dock" clock={false} />
}

/**
 * Utilities clock seat occupant: the session header's right-hand utilities,
 * left of the open-in-app control. Its own 1s timer and no payload fetch, so
 * it keeps walking while the host half is off (the 2026-10-29
 * always-visible-clock ruling outranks the old die-with-the-chip cost) and
 * repaints only when the minute string changes.
 * @param props - the shell's locale translator.
 * @returns the clock read-out.
 */
export function SysmonClock({ t }: SysmonChipProps) {
  const dayTime = useDayTime()
  const hover = useHoverSeconds()
  return (
    // The utilities seat sits at the top-right of the viewport, so the bubble
    // prefers `bottom` — `placeTooltip` flips it rather than covering the cell.
    <Tooltip label={clockHoverLabel} side="bottom" delayMs={TOOLTIP_DELAY_MS} portal>
      <span
        className={css.clock}
        data-dsh-plugin="sysmon"
        data-dsh-part="clock"
        aria-label={t('clock.aria')}
        onMouseEnter={hover.onMouseEnter}
        onMouseLeave={hover.onMouseLeave}
      >
        <span className={css.v}>{dayTime}</span>
      </span>
    </Tooltip>
  )
}

/**
 * Fallback seat occupant: the conversation-header leading cell, the only
 * header position that exists without a Session and stays rendered while a
 * blank Session header hides the utilities row. Renders nothing while a
 * primary copy is mounted, so exactly one chip paints at a time. Carries the
 * wall-clock cell itself, because these states have no utilities row to read
 * it from.
 * @param props - the shell's locale translator.
 * @returns the chip body with its clock, or null while the primary seat is
 *   occupied.
 */
export function SysmonFallbackChip({ t }: SysmonChipProps) {
  const [primary, setPrimary] = useState(primaryMounted)
  useLayoutEffect(() => {
    setPrimary(primaryMounted())
    return subscribePrimary(() => { setPrimary(primaryMounted()) })
  }, [])
  if (primary) return null
  return <SysmonBody t={t} seat="header" clock />
}
