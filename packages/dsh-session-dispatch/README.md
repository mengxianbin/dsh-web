# dsh-session-dispatch

English | [中文](README.zh.md)

Pure-REST session dispatch for DSH Web: `POST /api/session-dispatch` creates a
Session pinned to a named Workspace through the Host's own session service and
queues its first prompt, answering `{ ok: true, sessionId }`. A dispatch may
carry an opaque `taskRef` for collision gating: while that taskRef still
has a live session the same dispatch is refused with `409`. The quick ledger
(`$DSH_HOME/dispatch-bindings.json`) has lost its writer
(bindings-writer-drop-1203): a dispatch appends nothing, so the file no
longer grows with dispatches. The ledger keeps only its regression-gate read
face (findAlive); the `GET /api/session-dispatch/bindings` endpoint was
removed by bindings-retire-consumers-1202 — consumers read the native
`GET /api/session.query` face instead.
`POST /api/session-send` delivers one prompt onto an existing Session
(queue by default; an optional `mode` field steers into the running turn's
next step boundary).
`POST /api/session-stop` cancels an existing Session's active turn — the
pending inbox survives, so the Session can be woken again through
session-send. Every
dispatch also declares a `sessionClass` (`human` by default; `bot-boss` for
bot duty sessions; `bot-worker` for bot-dispatched task work; the legacy `bot`
spelling normalizes to `bot-worker`) into the Session's own extension area
(`extensions.attention`, written through `sessionController.updateExtensions`
and persisted as the session's sidecar `state.json` — session-attention-ext-
1228; the device-level `$DSH_HOME/session-attention.json` account is retired
by a one-time boot migration and no pin is applied anywhere), and every
persisted class is folded into the
`sessionClass` Session projection so it rides `SessionSummary
.projectionValues` — the same list channel the session id comes from.
Host-only — the package declares no `dsh.client`
face, so nothing appears in the browser roster.

## Why

Programmatic dispatch historically drove the web UI through a dedicated CDP
Chrome instance (hover a workspace row, DOM-click "new session", inject the
task book into the composer, click send). That channel pays a browser spawn on
every dispatch and breaks whenever the layout shifts. This plugin replaces it
with one loopback-fenced POST: no browser, no cookie minting, no UI coupling.

## Install

Local link install (this package is not published to npm):

```powershell
dsh plugin --profile <name> add link:<repo>/packages/dsh-session-dispatch
```

The single bundle row (`session-dispatch`) mounts the Host routes. Restart the
Host (or rely on live patch reload) to activate.

## API

Every route is loopback-only (RFC 5735 127/8, `::1`, IPv4-mapped, plus
same-origin markers); remote sockets answer `403`.

### `POST /api/session-dispatch`

Body (JSON, at most 1 MiB):

| field | type | required | meaning |
|-------|------|----------|---------|
| `workspaceId` | string | yes | Workspace the new Session joins (pins the working directory) |
| `prompt` | string | yes | First user message, queued like a composer send |
| `title` | string | no | Session title, applied via the rename command |
| `mode` | string | no | Agent preset id passed to session create |
| `permission` | string | no | One of `read-only`, `workspace-write`, `danger-full-access`; pinned with `/permission` before the prompt |
| `taskRef` | string | no | Opaque caller-chosen task reference (recommended shape `<board path>#<item anchor>`); gates re-dispatch — the live-session check reads the native `GET /api/session.query` live row (fsm-retire L8b 批3a 换源) plus the quick ledger's live-binding regression gate, and writes no ledger row. A `bot-boss` or anchor-less dispatch is exempt from the gate (boss rotation never double-blocks). A `bot-worker` dispatch must carry it (worker bottom line, no-ticket-scan-1203②): missing = `400 TICKET_REQUIRED`, and an anchored ref whose board row does not exist = `400 BOARD_ROW_BLOCKED` (fail-closed, refused before any session work) |
| `sessionClass` | string | no | `human`, `bot-boss`, or `bot-worker` (default `human` when absent; legacy `bot` accepted as `bot-worker`): the Session's attention class, persisted as the Session's own `extensions.attention` record (session-attention-ext-1228). It feeds the archive identity gate, the managed-mode default and the hover card; the retired default-pin leg applies nothing (user ruling 2026-12-28, "UI pin 已废") |

Responses: `200 { ok, sessionId }`, `400` invalid body, rejected Host
command, or a refused worker ticket (`TICKET_REQUIRED` / `BOARD_ROW_BLOCKED`),
`403` non-loopback, `404` unknown workspace, `405` wrong method,
`409 { ok, taskRef, sessionId }` when the taskRef still has a live session
(dead bindings — archived or removed sessions — do not gate). The
gate-to-dispatch section runs one request at a time per taskRef in-process, so
of two concurrent dispatches of one taskRef exactly one answers `200` and the
other answers `409`. For `human` and `bot-boss` classes a dispatch without
`taskRef` behaves exactly as before; a `bot-worker` dispatch without one is
refused `400`. The
quick-ledger writer is gone (bindings-writer-drop-1203): a dispatch appends no
ledger row, the response carries neither `bindingRecorded` nor `bindingError`,
and the failed-binding-write branch left with the writer — one `200` shape
only. A failed attention-ledger write answers `200` with
`attentionRecorded: false` for the same session-is-live reason.

#### Attention records (extension carrier)

The attention ledger classifies Sessions into their own extension area
(`extensions.attention`, one string-JSON record per Session):
the Host startup pass fills a `human` record for every current workspace
member that has none (undeclared Sessions predate the record and count as
`human`), the dispatch declaration writes at creation (overwriting a
differing class — the declaration is the freshest fact), and the first real
user message covers anything both missed. There is **no pin**: the
default-pin leg retired with the device-level account (user ruling
2026-12-28, "UI pin 已废"). Subagent children, side threads, and forks
(never workspace members) are never recorded. An unreadable row face
(`session.query` down) skips the pass with a loud warning instead of
clobbering a stored class, while a dispatch declaration — made against a
Session this call just created — writes even when the read came back
empty.

The retired `$DSH_HOME/session-attention.json` account is handled once at
boot (`src/host/legacy-attention.ts`): current workspace members' records
are folded into their Sessions through the SAME `updateExtensions` write
path (fresher Session records win, non-member records are dropped by
design), then the file is renamed to
`session-attention.json.retired-<epoch>`; a corrupt document is quarantined
to `.corrupt-<epoch>` instead. Any unresolved step keeps the file in place
and warns loudly — the next boot retries (⛔ never a silent partial).

Every class the ledger persists is also folded into the **`sessionClass`
Session projection** (`src/host/class-projection.ts`, record type
`plugin:session-dispatch/attention`): a live write appends the class onto
the Session's own log through the ledger's `onClassSettled` seam, and a
once-per-boot backfill mirrors every recorded class onto Sessions that
predate the record — a zero-I/O skip when the checkpoint already carries
the class, otherwise one write-open append (only when the record is
missing) plus a cold refold that refreshes the checkpoint (a new
projection key never cues the controller's cold repair, so the backfill
owns that write-back). The value then rides `SessionSummary
.projectionValues`, so `GET /api/session-dispatch/attention` remains the
diagnostic read face while consumers read the list snapshot.

### `POST /api/session-send`

Deliver one prompt onto an existing Session — the REST mirror of typing into a
live session's composer (cross-session delivery: one session's output becomes
another session's input). Body (JSON, at most 1 MiB):

| field | type | required | meaning |
|-------|------|----------|---------|
| `sessionId` | string | yes | Target existing Session (created earlier, still alive) |
| `prompt` | string | yes | The message to deliver |
| `mode` | string | no | `"queue"` (default) or `"steer"`; any other value is a 400 naming the field |

Delivery semantics: `queue` — the default, and the exact behavior of the
pre-field wire — makes a busy Session consume the message as a fresh turn
after the current one and an idle Session start a turn at once. `steer`
injects the message at the current turn's next step boundary, so a busy
Session reads it inside the turn it is already running; an idle or stopped
Session keeps the wake-turn path (the prompt opens a new turn). Each
delivered `steer` is ACK-tracked from delivery to the model's first response
that read it, emitted as one structured `[steer-ack]` line.
Responses: `200 { ok, sessionId }` — plus, when the target Session still has
an unsettled ask card, `parked: "user-question"` and
`hint: "已入队，待 ask 结清"`: the message sits in the durable inbox but the
ask gate holds it until the card settles (session-send-park-visibility-1201;
both fields absent otherwise, byte-identical to the pre-field body), `400`
invalid body (including an unknown
`mode`) or `session/*` Host rejection (missing, archived, or disposed
session), `403` non-loopback, `405` wrong method. Pointer discipline for long
bodies: commit the text to git first and send only the path plus a one-line
instruction — the 900,000 character cap is a ceiling, not the intended shape.

### `POST /api/session-stop`

Cancel an existing Session's active turn — the REST mirror of the Stop
button for programmatic callers (a successor nudging a stuck predecessor, a
watchdog unwedging a session before the save/archive hop). The Host cancel
aborts the live turn cooperatively and keeps the pending inbox, so the
Session can be woken again through `POST /api/session-send`; no stop-entry
is sent, so the durable cause stays entry-less. Body (JSON, at most 1 MiB):

| field | type | required | meaning |
|-------|------|----------|---------|
| `sessionId` | string | yes | Target existing Session whose active turn is cancelled |
| `actor` | string | no | Audit-only label written into one structured `[session-stop]` log line; it never reaches the cancel call |

Responses: `200 { ok: true, accepted: true }`, `400` invalid body or
`session/*` Host rejection (`session/not-found` for a detached target, the
subagent ownership refusal), `403` non-loopback, `405` wrong method. The
`actor` is logged only: no ledger schema changes.

### `GET /api/session-dispatch/health`

Liveness probe for restart verification: `200 { ok: true, service:
"dsh-session-dispatch" }`.

### `GET /api/session-dispatch/bindings` (removed)

Endpoint removed by `bindings-retire-consumers-1202`: consumers read the
native `GET /api/session.query` face instead. The ledger file itself stays
(append-only history; the 409 regression gate still reads live bindings
through `findAlive`).

## Layout

- `src/index.ts` — plugin entry: injects `webServer`, `sessionController`,
  `workspaceRegistry`; registers the dispatch, health,
  session-send, and session-stop routes; runs the attention startup pass,
  the first-message classification hook, and the `sessionClass` backfill
  pass that follows it.
- `src/host/class-projection.ts` — the `sessionClass` projection: the
  triclass fold from `plugin:session-dispatch/attention` records, the live
  append seam, and the once-per-boot ledger → log backfill (fast-path
  checkpoint skip, write-open append, cold refold).
- `src/host/routes.ts` — body validation, the `taskRef`/binding contracts,
  and the route factories (dispatch, health, bindings, session-send,
  session-stop).
- `src/host/bindings.ts` — the quick ledger: atomic binding persistence under
  `$DSH_HOME`, live-aliveness lookup, fail-open corrupt-ledger rebuild.
- `src/host/attention.ts` — the attention ledger: one `extensions.attention`
  record per Session, read in batches off `GET /api/session.query?ids=` and
  written through `sessionController.updateExtensions` (the harness persists
  it as the session's `state.json`); workspace-membership gating, the
  startup/declaration/first-message settle paths, fail-open on an unreadable
  row face.
- `src/host/legacy-attention.ts` — one-time migration and retirement of the
  device-level `$DSH_HOME/session-attention.json` account (members-only
  fold-in, retire/quarantine rename, no silent partial).
- `src/host/loopback.ts`, `src/host/http.ts`, `src/dsh-home.ts`,
  `src/mount-once.ts` — generated copies of the repository-shared host modules
  (edit `shared/host/*` and run `node scripts/sync-shared.mjs`).

## License

Apache-2.0
