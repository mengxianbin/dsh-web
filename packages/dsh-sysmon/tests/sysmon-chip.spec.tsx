// @vitest-environment jsdom
/** Sysmon header chip: values, warn coloring, the 404 hide contract, the A-case net reading, the client-side freshness face. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { SysmonChip, SysmonClock, SysmonFallbackChip, chipTitle, formatDayTime, formatGB, netLine } from '../src/client/SysmonChip.tsx'
import { zh } from '../src/client/locales.ts'
import type { SysmonKey } from '../src/client/locales.ts'
import type { SysmonNet, SysmonPayload } from '../src/core/types.ts'

/** Minimal translate over the zh dictionary. */
function makeTranslate() {
  return (key: string) => zh[key as SysmonKey] ?? key
}

/** The network reading fixtures carry by default: no fresh probe round. */
function netFixture(overrides: Partial<SysmonNet> = {}): SysmonNet {
  return { rttMs: null, rttAt: null, probe: 'api.deepseek.com', connMs: null, connAt: null, connVia: null, ttftMs: null, failures: 0, provider: null, warn: false, ...overrides }
}

function payload(
  overrides: Partial<NonNullable<SysmonPayload['latest']>> = {},
  warn = { cpu: false, mem: false, disk: false },
  net: SysmonNet = netFixture(),
): SysmonPayload {
  return {
    ok: true,
    at: 1_761_330_000_000,
    latest: {
      t: 1_761_330_000_000,
      cpu: 12.4,
      mem: 61.2,
      memUsedBytes: 9_600_000_000,
      memTotalBytes: 15_700_000_000,
      diskBusy: 8.1,
      diskRead: 1_258_291,
      diskWrite: 419_430,
      ...overrides,
    },
    warn,
    thresholds: { cpu: 90, mem: 90, disk: 90 },
    net,
  }
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

/**
 * jsdom has no layout, so the controlled Tooltip can neither size its bubble
 * nor tell a mouse from a touch (2026-12-09 row C: every sysmon seat now rides
 * `@deepseek-ai/dsh-client-ui-primitives` instead of a native `title`). Hand
 * it a fixed bubble box and a hover-capable pointer, exactly as the primitives'
 * own spec does.
 */
function stubTooltipGlobals(): void {
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: true })))
  vi.stubGlobal('ResizeObserver', class implements ResizeObserver {
    constructor(private readonly callback: ResizeObserverCallback) {}
    observe(target: Element): void {
      const size: ResizeObserverSize = { inlineSize: 160, blockSize: 24 }
      this.callback([{
        target,
        borderBoxSize: [size],
        contentBoxSize: [size],
        devicePixelContentBoxSize: [size],
        contentRect: new DOMRect(0, 0, size.inlineSize, size.blockSize),
      }], this)
    }
    unobserve(): void {}
    disconnect(): void {}
  })
}

/** Enter a hover the Tooltip reacts to AND the chip's freeze ref reacts to. */
function hoverIn(element: Element): void {
  fireEvent.mouseEnter(element)
}

function hoverOut(element: Element): void {
  fireEvent.mouseLeave(element)
}

describe('SysmonChip', () => {
  it('renders the three rounded read-outs from the host payload', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      status: 200,
      ok: true,
      json: async () => payload(),
    })))
    render(<SysmonChip t={makeTranslate()} />)
    await waitFor(() => {
      expect(screen.getByText('12%')).toBeTruthy()
      expect(screen.getByText('61%')).toBeTruthy()
      expect(screen.getByText('8%')).toBeTruthy()
    })
    const chip = screen.getByLabelText(zh['chip.aria'])
    expect(chip.getAttribute('data-dsh-plugin')).toBe('sysmon')
    expect(chip.getAttribute('data-dsh-part')).toBe('chip')
    expect(chip.getAttribute('data-warn')).toBeNull()
  })

  it('reddens warned metrics and lists them in data-warn', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      status: 200,
      ok: true,
      json: async () => payload({ cpu: 96, mem: 94, diskBusy: 106.3 }, { cpu: false, mem: true, disk: true }),
    })))
    render(<SysmonChip t={makeTranslate()} />)
    await waitFor(() => expect(screen.getByLabelText(zh['chip.aria'])).toBeTruthy())
    const chip = screen.getByLabelText(zh['chip.aria'])
    expect(chip.getAttribute('data-warn')).toBe('mem disk')
    // 106.3 clamps to 100 for display.
    expect(screen.getByText('100%')).toBeTruthy()
    expect(screen.getByText('94%').className).toContain('vWarn')
  })

  it('renders placeholders before the first response', () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Promise(() => {})))
    render(<SysmonChip t={makeTranslate()} />)
    expect(screen.getAllByText('—')).toHaveLength(4)
  })

  it('renders the round trip alone and never reddens the net cell, even with counted failures', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      status: 200,
      ok: true,
      json: async () => payload({}, { cpu: false, mem: false, disk: false }, netFixture({ rttMs: 128.4, rttAt: 1_761_330_000_000, failures: 3, provider: 'deepseek', warn: true })),
    })))
    render(<SysmonChip t={makeTranslate()} />)
    // 2026-10-28 display ruling (彻底撤): no ⚠n badge, no red net state —
    // the 10-minute failure window cannot represent the present moment.
    await waitFor(() => expect(screen.getByText('128ms')).toBeTruthy())
    const chip = screen.getByLabelText(zh['chip.aria'])
    expect(chip.getAttribute('data-warn')).toBeNull()
    expect(screen.getByText('128ms').className).not.toContain('vWarn')
    expect(screen.queryByText(/⚠/)).toBeNull()
    expect(screen.getByText(zh['chip.net'])).toBeTruthy()
  })

  it('degrades to the dash when a pre-A-case host serves no rttMs', async () => {
    // Reverse window of the A-case wire change: the payload still carries
    // the retired connection reading (connMs), the new client must render a
    // dash instead of reusing it as if it were an RTT.
    const oldHostNet = { connMs: 477, connAt: 1_761_330_000_000, connVia: 'proxy', ttftMs: null, failures: 0, provider: null, warn: false } as unknown as SysmonNet
    vi.stubGlobal('fetch', vi.fn(async () => ({
      status: 200,
      ok: true,
      json: async () => payload({}, { cpu: false, mem: false, disk: false }, oldHostNet),
    })))
    render(<SysmonChip t={makeTranslate()} />)
    await waitFor(() => expect(screen.getByText('12%')).toBeTruthy())
    const dashes = screen.getAllByText('—')
    expect(dashes).toHaveLength(1)
  })

  it('shows a bare dash for the net metric when the window is empty', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      status: 200,
      ok: true,
      json: async () => payload({}, { cpu: false, mem: false, disk: false }, netFixture()),
    })))
    render(<SysmonChip t={makeTranslate()} />)
    await waitFor(() => expect(screen.getByText('12%')).toBeTruthy())
    // cpu/mem/disk have values; only the net metric falls back to the dash.
    const dashes = screen.getAllByText('—')
    expect(dashes).toHaveLength(1)
    expect(screen.getByLabelText(zh['chip.aria']).getAttribute('data-warn')).toBeNull()
  })

  it('hides itself entirely when the host route 404s', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ status: 404, ok: false })))
    const { container } = render(<SysmonChip t={makeTranslate()} />)
    await waitFor(() => expect(container.querySelector('[data-dsh-plugin="sysmon"]')).toBeNull())
  })

  it('keeps the last snapshot when a later poll fails', async () => {
    let call = 0
    vi.stubGlobal('fetch', vi.fn(async () => {
      call += 1
      if (call === 1) return { status: 200, ok: true, json: async () => payload() }
      throw new Error('transport down')
    }))
    render(<SysmonChip t={makeTranslate()} />)
    await waitFor(() => expect(screen.getByText('12%')).toBeTruthy())
    // The failing second poll must not clear the rendered values.
    await new Promise((resolve) => setTimeout(resolve, 1100))
    expect(screen.getByText('12%')).toBeTruthy()
  })

  it('freezes the chip tooltip while hovered so the 1s payload tick never flickers it', async () => {
    // Bug (2026-10-28): the native tooltip is dismissed whenever `title` is
    // rewritten under the pointer, so a per-second payload made it blink
    // once a second. Row C moved the chip onto a controlled Tooltip (no
    // native `title` left to blink), but the frozen-snapshot contract that
    // bug was fixed for is unchanged: the label holds for the whole hover and
    // resumes from the latest payload on leave.
    stubTooltipGlobals()
    let call = 0
    vi.stubGlobal('fetch', vi.fn(async () => {
      call += 1
      const doc = call === 1 ? payload() : payload({ memUsedBytes: 10_000_000_000 })
      return { status: 200, ok: true, json: async () => doc }
    }))
    render(<SysmonChip t={makeTranslate()} />)
    const chip = await screen.findByLabelText(zh['chip.aria'])
    // The native `title` is gone: the bubble is a portaled, controlled node.
    expect(chip.getAttribute('title')).toBeNull()
    await waitFor(() => expect(screen.getByText('12%')).toBeTruthy())
    hoverIn(chip)
    const bubble = await screen.findByRole('tooltip')
    expect(bubble.parentElement).toBe(document.body)
    await waitFor(() => expect(bubble.textContent).toContain('8.9'))
    // Poll tick #2 lands mid-hover (memDetail would change 8.9 → 9.3).
    await new Promise((resolve) => setTimeout(resolve, 1_100))
    expect(call).toBeGreaterThanOrEqual(2)
    expect(screen.getByRole('tooltip').textContent).toContain('8.9')
    expect(screen.getByRole('tooltip').textContent).not.toContain('9.3')
    // Leave resumes the live title from the latest payload: re-entering now
    // reads 9.3, proving the snapshot was frozen rather than stale.
    hoverOut(chip)
    await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull())
    hoverIn(chip)
    await waitFor(() => expect(screen.getByRole('tooltip').textContent).toContain('9.3'))
  })
})

describe('freshness (client-side age judgment)', () => {
  it('grays the read-outs and appends the age suffix past 3s without an arrival, and clears on the next sample', async () => {
    // Stale fixture (freshness-pill-1201): the host answers once, then
    // stalls. The judgment is this browser's own clock — a stalled host must
    // not keep posing as live (2026-12-01 storm: Available measured
    // 280MB/1.7% while the panel showed 「20% 可用」).
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-01T12:00:00.000Z'))
    let stalled = false
    vi.stubGlobal('fetch', vi.fn(async () => {
      if (stalled) throw new Error('host stalled')
      return { status: 200, ok: true, json: async () => payload() }
    }))
    render(<SysmonChip t={makeTranslate()} />)
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    let chip = screen.getByLabelText(zh['chip.aria'])
    // Fresh on arrival: normal face — no gray class, no age suffix.
    expect(chip.getAttribute('data-stale')).toBeNull()
    expect(screen.queryByText(/\d+s前/)).toBeNull()
    // Host stalls: >3s without an arrival → gray face + 「Ns前」 suffix,
    // while the last snapshot stays on screen (the face goes gray, it never
    // disappears).
    stalled = true
    await act(async () => { await vi.advanceTimersByTimeAsync(4_000) })
    chip = screen.getByLabelText(zh['chip.aria'])
    expect(chip.getAttribute('data-stale')).toBe('true')
    expect(chip.className).toContain('chipStale')
    expect(screen.getByText('4s前')).toBeTruthy()
    expect(screen.getByText('61%')).toBeTruthy()
    // Reversal: the next fresh sample clears both signals.
    stalled = false
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
    chip = screen.getByLabelText(zh['chip.aria'])
    expect(chip.getAttribute('data-stale')).toBeNull()
    expect(chip.className).not.toContain('chipStale')
    expect(screen.queryByText(/\d+s前/)).toBeNull()
  })

  it('stays in the normal face while samples keep arriving (fresh fixture)', async () => {
    // The reversal's other half: four seconds of continuous arrivals must
    // never trip the judgment, however long the run is.
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-01T12:00:00.000Z'))
    vi.stubGlobal('fetch', vi.fn(async () => ({ status: 200, ok: true, json: async () => payload() })))
    render(<SysmonChip t={makeTranslate()} />)
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    // Unrolled (not a loop): oxlint no-await-in-loop — each second its own
    // act window so the arrival and the re-render settle between ticks.
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
    const chip = screen.getByLabelText(zh['chip.aria'])
    expect(chip.getAttribute('data-stale')).toBeNull()
    expect(chip.className).not.toContain('chipStale')
    expect(screen.queryByText(/\d+s前/)).toBeNull()
    expect(screen.getByText('61%')).toBeTruthy()
  })

  it('fails open before the first arrival: an unjudgeable age never invents a gray face', async () => {
    // Fail-open (freshness-pill-1201): no arrival time means no judgment —
    // the current display (the placeholders) is kept untouched.
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-01T12:00:00.000Z'))
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('host down') }))
    render(<SysmonChip t={makeTranslate()} />)
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
    const chip = screen.getByLabelText(zh['chip.aria'])
    expect(chip.getAttribute('data-stale')).toBeNull()
    expect(chip.className).not.toContain('chipStale')
    expect(screen.queryByText(/\d+s前/)).toBeNull()
    expect(screen.getAllByText('—')).toHaveLength(4)
  })
})

describe('clock cell', () => {
  it('renders the local WED MM-DD HH:MM read-out as the utilities clock', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 9, 29, 20, 33, 0))
    render(<SysmonClock t={makeTranslate()} />)
    expect(screen.getByText('THU 10-29 20:33')).toBeTruthy()
    const clock = screen.getByLabelText(zh['clock.aria'])
    expect(clock.getAttribute('data-dsh-plugin')).toBe('sysmon')
    expect(clock.getAttribute('data-dsh-part')).toBe('clock')
    // The clock cell carries no unit label: WED MM-DD HH:MM reads
    // unambiguously and the cell keeps its width when the container query
    // strips labels.
    expect(clock.querySelector('span + span')).toBeNull()
  })

  it('keeps seconds off the body and puts them on the hover face (q34-clock)', async () => {
    // 2026-12-09 ask `q34-clock`: 「时钟控件 hover + 星期 都做」. The body keeps
    // the 2026-10-29 minute-precision no-motion ruling; the seconds a reader
    // asks for live on the controlled bubble, which also resolves them while
    // it is visible so a long hover never reads a frozen second.
    stubTooltipGlobals()
    render(<SysmonClock t={makeTranslate()} />)
    const clock = await screen.findByLabelText(zh['clock.aria'])
    expect(clock.textContent).toMatch(/^(?:SUN|MON|TUE|WED|THU|FRI|SAT) \d{2}-\d{2} \d{2}:\d{2}$/)
    expect(clock.textContent).not.toMatch(/\d{2}:\d{2}:\d{2}/)
    // No bubble at rest: the seat is a plain span until someone asks.
    expect(screen.queryByRole('tooltip')).toBeNull()
    hoverIn(clock)
    const bubble = await screen.findByRole('tooltip')
    expect(bubble.parentElement).toBe(document.body)
    expect(bubble.textContent).toMatch(/^\d{2}:\d{2}:\d{2}$/)
    hoverOut(clock)
    await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull())
  })

  it('never rides the dock copy: the primary chip renders no clock cell', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 9, 29, 20, 33, 0))
    vi.stubGlobal('fetch', vi.fn(async () => ({
      status: 200,
      ok: true,
      json: async () => payload(),
    })))
    render(<SysmonChip t={makeTranslate()} />)
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(screen.getByText('12%')).toBeTruthy()
    // The utilities own the wall clock for an open Session: the dock copy
    // must not paint a second one.
    expect(screen.queryByText(/^(?:SUN|MON|TUE|WED|THU|FRI|SAT) \d{2}-\d{2} \d{2}:\d{2}$/)).toBeNull()
    expect(screen.queryByLabelText(zh['clock.aria'])).toBeNull()
  })

  it('keeps the fallback copy walking while the host stops answering', async () => {
    // 2026-10-29 ruling: the clock is a taskbar replacement, so it must tick
    // on its own clock — a transport failure freezes the payload read-outs but
    // must never freeze the time (a stale clock lies worse than a dash).
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 9, 29, 20, 33, 55))
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('transport down') }))
    render(<SysmonFallbackChip t={makeTranslate()} />)
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(screen.getByText('THU 10-29 20:33')).toBeTruthy()
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })
    expect(screen.getByText('THU 10-29 20:34')).toBeTruthy()
    // Payload read-outs stay degraded while the clock does not.
    expect(screen.getAllByText('—')).toHaveLength(4)
  })

  it('keeps the fallback clock when the host route 404s', async () => {
    // The read-outs die with the host half; time does not (the utilities
    // clock has the same guarantee for open Sessions — see the apply spec).
    vi.stubGlobal('fetch', vi.fn(async () => ({ status: 404, ok: false })))
    render(<SysmonFallbackChip t={makeTranslate()} />)
    await waitFor(() => expect(screen.queryByLabelText(zh['chip.aria'])).toBeNull())
    expect(screen.getByLabelText(zh['clock.aria'])).toBeTruthy()
    expect(screen.getByText(/^(?:SUN|MON|TUE|WED|THU|FRI|SAT) \d{2}-\d{2} \d{2}:\d{2}$/)).toBeTruthy()
  })

  it('re-syncs on the visibility edge so a backgrounded tab never paints a stale minute', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 9, 29, 20, 33, 0))
    render(<SysmonClock t={makeTranslate()} />)
    expect(screen.getByText('THU 10-29 20:33')).toBeTruthy()
    // Jump the wall clock while the tab is hidden: intervals do not run for a
    // hidden document, so only the visibility edge can catch this up.
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true })
    vi.setSystemTime(new Date(2026, 9, 29, 21, 5, 0))
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
    expect(screen.getByText('THU 10-29 20:33')).toBeTruthy()
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(screen.getByText('THU 10-29 21:05')).toBeTruthy()
  })
})

describe('chipTitle', () => {
  it('joins header, disk, memory and stamp lines with GB and MB/s read-outs', () => {
    const title = chipTitle(payload(), makeTranslate())
    expect(title).toContain(zh['chip.title'])
    expect(title).toContain('1.2')
    expect(title).toContain('0.4')
    expect(title).toContain('8.9')
    expect(title).toContain('14.6')
    expect(title).toContain('5.7')
  })

  it('omits the disk line while disk fields are null', () => {
    const title = chipTitle(payload({ diskBusy: null, diskRead: null, diskWrite: null }), makeTranslate())
    expect(title).not.toContain('MB/s')
  })

  it('falls back to the bare header before the first payload', () => {
    expect(chipTitle(null, makeTranslate())).toBe(zh['chip.title'])
  })

  it('carries the round trip and the ICMP measurement note — no failure or route text', () => {
    // The fixture still carries a counted failure with a provider route: the
    // display must ignore all of it (2026-10-28 彻底撤 ruling).
    const title = chipTitle(payload({}, undefined, netFixture({ rttMs: 96.2, rttAt: 1_761_330_000_000, failures: 1, provider: 'deepseek', warn: true })), makeTranslate())
    expect(title).toContain('往返 96ms')
    expect(title).not.toContain('失败')
    expect(title).not.toContain('路由')
    expect(title).not.toContain('⚠')
    // Judge source 2026-10-28 ask `net-quality-semantics` (A-case): the
    // tooltip names the fixed reference target the RTT is measured against.
    expect(title).toContain(zh['chip.netPath'].replace('{target}', 'api.deepseek.com'))
    expect(title).not.toContain('{target}')
    // Retired wording must not resurface (connection segment / TTFT eras).
    expect(title).not.toContain('连接口径')
    expect(title).not.toContain('首包')
  })

  it('omits the measurement note when probing is disabled even with a reading', () => {
    const title = chipTitle(payload({}, undefined, netFixture({ rttMs: 19, rttAt: 1_761_330_000_000, probe: null })), makeTranslate())
    expect(title).toContain('往返 19ms')
    expect(title).not.toContain('测量口径')
  })

  it('omits the measurement note while the reading holds no fresh probe round', () => {
    const idle = chipTitle(payload({}, undefined, netFixture()), makeTranslate())
    expect(idle).toContain(zh['chip.netIdle'])
    expect(idle).not.toContain('测量口径')
    // Failures in the window change nothing in the display: no count, no
    // dash-vs-detail difference — just the same idle notice (no fresh RTT).
    const failuresOnly = chipTitle(payload({}, undefined, netFixture({ failures: 2, warn: true })), makeTranslate())
    expect(failuresOnly).toContain(zh['chip.netIdle'])
    expect(failuresOnly).not.toContain('失败')
    expect(failuresOnly).not.toContain('测量口径')
  })
})

describe('netLine', () => {
  it('shows the idle notice when the reading holds no fresh probe round', () => {
    expect(netLine(netFixture(), makeTranslate())).toBe(zh['chip.netIdle'])
  })

  it('renders only the round trip — no failure count, no route label', () => {
    const line = netLine(netFixture({ rttMs: 19, rttAt: 1_761_330_000_000, failures: 5, provider: 'deepseek', warn: true }), makeTranslate())
    expect(line).toBe(zh['chip.netDetail'].replace('{rtt}', '19ms'))
    expect(line).not.toContain('失败')
    expect(line).not.toContain('路由')
  })

  it('reads the idle notice when only failures landed in the window', () => {
    expect(netLine(netFixture({ failures: 2, warn: true }), makeTranslate())).toBe(zh['chip.netIdle'])
  })
})

describe('formatGB', () => {
  it('formats bytes as one-decimal gigabytes', () => {
    expect(formatGB(16 * 1024 ** 3)).toBe('16.0')
    expect(formatGB(0)).toBe('0.0')
  })
})

describe('formatDayTime', () => {
  it('prefixes a fixed English weekday to the zero-padded MM-DD HH:MM', () => {
    // 2026-12-09 ask `q34-clock`: one English three-letter form for every
    // locale (no toLocaleDateString), so the cell's width never varies by
    // system language and no locale key is needed.
    expect(formatDayTime(new Date(2026, 0, 5, 7, 4, 9).getTime())).toBe('MON 01-05 07:04')
    expect(formatDayTime(new Date(2026, 11, 31, 23, 59, 59).getTime())).toBe('THU 12-31 23:59')
  })
})