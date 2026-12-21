# dsh-session-revive

English | [中文](README.zh.md)

Shadow-first automatic session revival for DSH Web: the plugin observes every
`turn/end` error, classifies its failure code, and for revive-class codes
(`TRANSPORT`, `TIMEOUT`, plus `content_filter` and `MALFORMED_RESPONSE`
since the 2026-11-08 admission ruling) applies the ruled per-session revival
account —
rolling 4h x 4 quota per chain, wall-class suspension at zero cost until
`resetsAt`, a 10-minute circuit breaker, same-cause wave holds released
staggered after a 5-minute quiet period, and the 1M context watermark.
Two stop causes join the same account per the 2026-11-07 triage ruling
(design §7): a `max-tokens` turn end (the provider answered, the output hit
the ceiling) and the goal-round-driver's durability flush failure (observed
through a logger exporter tap). Excluded causes — human abort, session
resume/fork markers, goal block/complete — are never continued; they only
write a `stop-parked` evidence line. At activation the plugin also runs a
boot sweep (2026-11-08 ruling, design §4.2): it actively scans for orphan
turns — sessions whose stored log ends in an unclosed `turn/start`, plus a
session already closed by an error turn (design §4.2 rule two) or by the
crash `interrupted` closer (restart-killed leg,
restart-killed-no-revive-1130; both confirmed against the raw log) — judges
中断归因 = 重启 (only process death leaves a turn open), and wakes each
confirmed orphan through the same staggered
nudge with zero quota consumption. A revive decision the v2 gate defers is
persisted to its own change-only ledger and replayed idempotently at the
next activation, so a Host restart no longer swallows it (rule one). Every
detection and decision is one
structured JSON log line. The default `shadow` mode never touches a session;
`mode: 'live'` queues a continue nudge through the Host session controller.
Host-only — the package declares no `dsh.client` face.

## What it does

- Classifies each `turn/end` error: revive-class (`TRANSPORT`, `TIMEOUT`,
  `content_filter`, `MALFORMED_RESPONSE`)
  enters the revival flow, wall-class records a zero-consumption suspension
  until `resetsAt`, and other codes are observed and logged only. A provider
  content-filter stop reaches the harness as the catch-all `PI_AI_ERROR` with
  the cause only in the message (`Provider finish_reason: content_filter`);
  the plugin refines that message back to `content_filter` before the lists
  classify (2026-11-08 admission ruling — the corpus re-run measured a human
  continue completing the next turn in 6/8 such sessions).
- Releases a wall suspension when the route moves (2026-11-07 ruling): a
  durable `model/selection` whose provider leaves the walled route clears the
  hold and rejoins the flow as one quota-consuming revive — stagger, breaker,
  and the 1M watermark unchanged; an unchanged provider (or an unobserved
  wall route) keeps the zero-consumption hold.
- Folds the two stop causes (design §7.2) into the same revival flow: a
  `max-tokens` turn end first clears any stale suspension (the provider did
  answer), then runs the account as a revive-class death; a durability flush
  failure warn line from the goal-round-driver is captured by a logger
  exporter tap and fed in the same way. Both consume the same 4h x 4 can,
  breaker, and waves as network deaths.
- Tags the live nudge by cause (design §7.2(4)): stop causes tell the model
  to `update_goal action=resume` first (the nudge turn carries direct-human
  authority), while `TRANSPORT`/`TIMEOUT` keep the plain "continue".
- Writes a `stop-parked` evidence line — never a continuation — for excluded
  stops (design §7.1): `turn/end` abort (with its cancel kind),
  `interrupted`/`forked` lifecycle markers, and `goal/change` block or
  complete.
- Runs the ruled account before every revival: breaker first (a re-death
  within 10 minutes of a revival stops that session for good), then
  suspension, the 1M watermark, the wave hold, and the rolling 4h x 4
  chain quota.
- Sweeps for restart orphans at activation (2026-11-08 ruling, design
  §4.2): the harness `turnBoundary` projection screens the session list for
  an open final turn, every candidate is confirmed by a raw stored-log read
  (the only source that distinguishes an open turn from a committed
  `interrupted` closer), and each confirmed orphan is nudged through the
  same staggered path — breaker-armed and 1M-watermark-checked, but
  quota-exempt, so status `counters`/`quota` never move. The sweep cannot
  wait for events: the `interrupted` closer is only written at the next
  resume (design §4.2 条3).
- Carries a deferred revive decision across a restart (design §4.2 rule
  one): a pending decision (planned time, channel, route evidence, cooldown
  deadline) is written change-only to `<dsh-home>/session-revive-pending.json`
  (bounded, atomic) and replayed idempotently at activation — no new
  decision count, no quota — while the read is fail-closed (a corrupt
  ledger skips ALL replay and logs one loud `pending-replay-skipped` line;
  宁漏不误复活). The sweep screen also admits a checkpoint-closed row whose
  `lastTurnOutcome` projection reads `error` (rule two) or `interrupted`
  (restart-killed leg): the raw log must then show the last `turn/end` as an
  error the policy still classifies as revivable, or as the crash
  `interrupted` closer (the loop never emits it live — a human stop lands as
  `aborted` and stays closed), before `decide` runs, and any other closed
  turn is never swept. All faces ride the existing zero-quota sweep channel
  — the four gates are unchanged.
- Holds sessions while a same-cause wave is open (2 or more identical error
  codes within 15 minutes) and releases them after 5 quiet minutes, with each
  revive spaced by the configured stagger and charged to its own chain.
- Serves `GET /api/session-revive/status` (loopback-only) with mode,
  counters, held/suspended/tripped state, per-chain quota usage, and the
  effective condition lists for post-restart verification and evidence
  review.

## Revival v2 gate (2026-11-16 design)

Since the 2026-11-16 design (`session-revival-v2-alert-inbox-1116`), every
revive decision — live and shadow alike — must clear the v2 gate before a
nudge may run. The ruled account above still decides quota, breaker, waves
and the watermark exactly as before; the v2 gate only withholds sends:

- **Fail-closed first gate**: at activation the plugin proves an archived
  session's transcript still decodes (multi-frame zstd walk, zero bad
  frames, at least one event). While that proof fails, every revival stays
  halted with a `v2-halt` log line — the relay save depends on that
  transcript, so nothing runs on a hunch.
- **Ask-card wake gate (2026-11-27 ruling)**: before an attempt opens, the
  tail is read from the harness user-questions projection (its projection
  cache, one synchronous read per gate call — no new timer, no polling). A
  session still holding an unsettled ask card — `active` non-empty, `open` or
  `continued` — defers with `why: 'ask-pending'` and parks in 60s re-check
  cycles until the card's answer or explicit skip empties `active`, then
  releases through the normal chain. An unreadable projection fails CLOSED
  with `why: 'ask-unknown'`: an unreadable card projection is never read as
  "no card". Event-driven decisions, the boot sweep and every wake release
  share this predicate, because all three reach the same two machine gates.
- **L2 probe gate**: before an attempt opens, the current route's provider
  baseURL is probed through the global fetch slot (the same egress real
  requests use), event-driven only while a session is parked, on a
  randomised 60–120s cadence. ANY HTTP response (4xx/5xx included) proves
  the path alive; only a connection-layer failure parks, and an L1 TCP
  check attributes it to `local-egress-down` vs `provider-path-down` —
  attribution only, L1 never grants permission, and no L3 token spend
  exists. A red run beyond the section-eight threshold N (suggested 2h,
  pending ruling) raises `probeRedAlarmed` in the state export.
- **Three-triage state machine**: each failure is triaged by its ACTUAL
  form (spend × progress, two-level boolean): 0-token → 10-minute cooldown
  plus a strike, three strikes stop as `zero-cost-3strike` (probe
  false-green / classification anomaly); spend without progress →
  structured-reason archive → relay depth 1 → 代劳 save (a recidive keeps
  the scene as `relay-recidive`); spend with progress → 10-minute cooldown
  plus exactly one progress retry (`progress-retry-failed` on
  re-failure); any completed turn clears every counter. A granted retry
  that dies 0-token re-joins the zero-cost channel — the form decides,
  never the attempt count.
- **Archive-relay-save chain**: transcript verify → spawn-target resolve →
  archive with the structured reason → relay spawn (the seed carries
  `relayDepth=1` and the 代劳 save first step) → ledger reason rewrite; a
  pre-flight refusal stops the chain before anything is archived.
- **State export**: `<dsh-home>/session-revive-v2-state.json`, written
  change-only, carries the bilateral §七 field set (`probe`,
  `zeroCostStrikes`, `relayDepth`, `stopped`, …) for the alert-inbox
  reader.

## Install

Local link install (this package is not published to npm):

```powershell
dsh plugin --profile <name> add link:<repo>/packages/dsh-session-revive
```

The single bundle row (`session-revive`) mounts the event listener, the wave
release timer, and the status route. Restart the Host (or rely on live patch
reload) to activate.

## Config

Plugin config as validated by the schemastery schema (defaults and clamps
live in one place in `src/config.ts`):

| field | type | default | meaning |
|-------|------|---------|---------|
| `enabled` | boolean | `true` | Master switch; `false` skips listeners, timers, and routes |
| `mode` | string (`shadow` or `live`) | `shadow` | `shadow` logs the full decision account and withholds only the send; `live` queues the nudge |
| `staggerMs` | number | `10000` | Minimum spacing between planned revivals; anything below `10000` clamps up to `10000` with a warning |
| `reviveCodes` | string[] | the ruled revive list (`TRANSPORT`, `TIMEOUT`, `content_filter`, `MALFORMED_RESPONSE`) | Replace the revive-class list wholesale; config moves where the list lives, changing values still requires a design §4.1 statistics re-run |
| `wallCodes` | string[] | the ruled wall list (design enumeration plus its `AUTH` and model-configuration families) | Replace the wall-class list wholesale, with the same ruling obligation |
| `redispatchEnabled` | boolean | `false` | Mounts the mechanical-redispatch leg (only in `live` mode; L8b 批3c: native reverse lookup → archive release → dispatch, zero FSM writes). Off by default as the `redispatch-killswitch-1211` stop-loss: the leg judged "unrevivable" from a bare 30-minute rescue-window timer, so a session parked on an unsettled ask was replaced by a second live session; the criteria are now implemented by `redispatch-liveness-1211`: a waiting gate (ask card / frozen / goal-blocked -> never chain) plus a death whitelist (the timer alone never chains - it needs a transcript decode failure or >=2 nudges with zero events), and `context-limit` / quota skips are held aside as generation/policy rather than death. Re-arming = config + restart |

The numeric ruled parameters are fixed by the design ruling and are not
configurable: a 4 hour window with 4 revivals per chain (only revive-class
deaths consume), a 10-minute breaker, a wave of 2 same-cause errors inside
15 minutes released after 5 minutes without a new same-cause error, and a
300000-token context watermark that parks instead of nudging. The two code
lists are the one configurable surface: their code defaults are the ruled
design values and profile config may replace either wholesale — config only
moves where the list lives, so changing values still requires a design
§4.1 statistics re-run before a new ruling. The status endpoint echoes the
effective lists (and which keys overrode), and a startup warning prints the
override loudly. Wall-class codes consume nothing and suspend the session
until `resetsAt`.

Every decision is one line through the Host logger: the
`dsh-session-revive ` prefix followed by a single JSON object stamped with
the active `mode`. The boot sweep adds its own evidence: one `boot-sweep`
summary line per activation (list/screen/read/revive counts), per-orphan
`decision` records carrying `code: "boot-sweep"`, and a loud
`boot-sweep-failed` line whenever it gives up (fail closed — an
unconfirmed session is never nudged). The pending ledger adds a
`pending-replay` line when a restart replays deferred decisions (with the
restored count), or a loud `pending-replay-skipped` line when the read
fails or the first gate is red.

## Security model

- The status route is loopback-only (RFC 5735 local addresses): remote
  sockets answer `403`, so session ids and counters never leave the machine.
- No credentials and no session data leaves the machine: the plugin listens
  to in-process session events, writes only its local ledgers under
  `<dsh-home>` (health, v2 state export, pending decisions), reaches the
  provider only through route probes and the Host's own request path, and,
  only in `live` mode, queues a text message to the errored session through
  the Host's own session controller.
- `shadow` (the default) performs zero sends, so a mounted-but-unconfigured
  plugin cannot disturb any session until someone deliberately sets
  `mode: 'live'`.

## Known limitations

- State is in-memory: breaker trips, suspensions, quota stamps, and wave
  holds reset when the Host restarts (the deferred pending decision is the
  one exception — it persists to its own ledger, design §4.2 rule one); the
  structured logs remain the durable evidence.
- Morning-report integration is not in place yet: breaker and skip evidence
  lives in the log stream, waiting for a reader.
- The `live` send path exists but has never run against a real session;
  flipping the switch belongs to a turn-on batch with its own verification.
- Sessions at or above the 1M watermark park for both human and bot
  classes; this plugin never relays a parked session to a fresh body.
- Subagent child sessions are in scope (the design covers all sessions);
  their `session.header.origin` is logged as evidence and an exclusion knob
  is deferred to tuning.
- Mid-turn silent deaths emit no `turn/end` event and are not detected here
  (the watchdog chain is a separate line).
- Codes outside both lists (for example `RATE_LIMIT`, or a `PI_AI_ERROR`
  whose message is not a content filter) neither
  revive nor suspend: only the design's wall enumeration parks a session.
- The durability stop cause couples to the goal-round-driver's exact warn
  wording (a regex over the logger stream); a driver wording change silently
  stops detection until the signature is updated.
- The first error of a forming wave is decided before the wave exists; if
  the network is already down, the breaker and the 4h x 4 quota bound the
  damage.
- The route-switch release needs the failing request's folded header: a wall
  observed without a route fails closed and keeps its hold, because proving
  the provider left the walled route requires both sides of the comparison.
- The sweep's screen trusts the projection checkpoint, which lags the log by
  the write-behind window (5 s / 200 events; mandatory flush only at
  creation, `turn/end`, and disposal): a hard-kill restart landing inside
  that window after an orphan's `turn/start` leaves that orphan unscreened
  until the next activation; a graceful restart flushes at session disposal
  and is caught. Screened candidates are always confirmed by a raw read, so
  the lag can only miss, never revive a closed session.
- The sweep revives every confirmed orphan regardless of age — no time window
  is ruled — so the first activation after install wakes the historical
  backlog in one staggered batch, bounded by the 1M watermark and the
  breaker like any other revival.
