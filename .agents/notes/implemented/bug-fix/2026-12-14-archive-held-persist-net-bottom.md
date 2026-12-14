# Agent Note: Persist the ARCHIVE-HELD intent and let the turn-end net-bottom honor it

Status: implemented

## Problem

The archive leg deliberately holds its POST from E8 until the E17 save endorsement (archive-abort-save-1202: landing `done` used to fire `ArchiveLeg` inside 10s and break push/merge). The hold itself was only ever a `console.warn` (`ARCHIVE-HELD ... reason=no-E17-yet`) plus an in-memory expectation that the turn-end net-bottom would catch up. The net-bottom (`janitor.ts` `releaseDeferred`) only consulted `readFsmDoneRows` — a session was archived at turn end only while its FSM record was still `done` and still named that session.

That breaks under the dispatch race observed on 2026-12-14 (`session-fe64a5c0`): E8 landed at 05:32:28Z, a new fire rebound the record 67 seconds later (E22 backlog + E1 active under `session-a3d69b27`), and the turn-end run then found no done row naming `session-fe64a5c0`. The intent evaporated with the warn line, the session stayed unarchived, and the only remaining paths were a human archive click or the 7-day `unarchived-stale-episode` escalation — exactly the attention tax the auto-repair line exists to remove. The self-archive escape is closed by design: the identity triclass table (R16) classifies `bot-worker` as archiving nothing, and impersonating `manual` is forbidden.

## Decision

Two coordinated changes:

1. **Persist the hold on the FSM record** (`packages/dsh-task-fsm`): a new optional `heldArchive: { sessionId, at }[]` field on `TaskRecord`, declared in `RecordSchema` with `.default(undefined)` — schemastery bare arrays inject `[]` on a missing key (measured 3.18), so the explicit undefined default is what keeps absence absent (freezeControl convention: no empty-array injection into old ledgers; in place it validates fail-closed). `routes.ts` records the intent at all three points where a session is handed to the archive leg: E8 with E17 already in history (immediate POST), E8 without E17 (the held window), and the E17 release branch (whose POST fails open). Entries are sticky — never actively cleared — deduped per session and capped at the most recent 8, so a long-lived record cannot grow unboundedly.
2. **Teach the net-bottom to consult it** (`packages/dsh-session-archive`): `reconcile.ts` gains `parseFsmArchiveIntents` / `readFsmArchiveIntents` (one read, one pass, done scan + held rows from records in ANY state; `parseFsmDoneRows` / `readFsmDoneRows` become behavior-identical views so existing callers are untouched), and `releaseDeferred` archives when the done row matches **or** a persisted held intent matches, logging `SERIAL-NET ... via=done|held`.

Sticky is safe because the ledger short-circuits first: an already-archived session returns before any scan, and a re-attempt answers `already-archived`. All existing gates still apply unchanged — identity (`serial-release` resolves as a channel, human-class), managed derivation (`bot-*` defaults to managed), seal, and the serial `noStopTurn` replay rules.

## Testing

- `dsh-task-fsm/tests/archive-leg.spec.ts`: new case pins the full race shape — E8 holds with zero POST and the warn, the intent reads back from the store (write → `RecordSchema` round-trip), E17 still releases the POST with the sticky entry intact, and E22 rebinding leaves the entry in place (`...record` spread preservation).
- `dsh-task-fsm/tests/schema-store.spec.ts`: `parseFsmFile` round-trips `heldArchive`, keeps it absent when absent (`.default(undefined)` — a bare schemastery array would inject `[]`), and rejects a malformed entry shape.
- `dsh-session-archive/tests/janitor.spec.ts`: the net-bottom archives a rebound (non-done) record purely from the persisted intent (`SERIAL-NET ... via=held`), leaves a session with no done row and no intent untouched, and short-circuits on the ledger when the held session is already archived (zero net log).
- `dsh-session-archive/tests/half-states.spec.ts`: the combined parse collects held rows from any record state with canonical ids, tolerates per-entry residue without throwing, keeps whole-document damage loud with the same errors as before, and the done scan stays byte-identical to the pre-split behavior.

## Alternatives considered

- **A separate held-intent file under `$DSH_HOME`.** Rejected: it would be written by `dsh-task-fsm` and read by `dsh-session-archive` — a second cross-package source of truth next to the FSM ledger the janitor already reads, with its own atomicity and lifecycle story. The record is already the single durable artifact both sides touch.
- **Clearing the entry at E17 when the POST fires.** Rejected: that POST is fail-open by design (failure leaves a trace and does not roll back the FSM write); clearing at fire time would recreate the lost-intent bug for exactly the failure the persistence exists to cover. The ledger makes sticky entries harmless instead.
- **Widening the net-bottom to infer intent from record history** (e.g. "this session was ever bound to a record that was ever done"). Rejected: a heuristic with no explicit commitment, expensive to reason about across rebinding chains, and it would archive sessions nobody ever handed to the leg.
- **Letting the bot-worker session archive itself.** Rejected: the identity triclass table (R16) is a user ruling — `bot-worker` archives nothing — and impersonating `manual` to slip past it is forbidden by the same ruling.
- **Treating the orphan as a restart/ops cleanup.** Rejected: restarts are user-gated here, a restart only clears the in-memory state once (the next race recreates the orphan), and the task line exists specifically to remove this class of human attention tax.

## Consequences

- The E8-to-E17 window race no longer orphans duty sessions: the turn-end backfill finds the persisted intent even after the record was rebound, so future races archive themselves instead of surfacing as 7-day escalations.
- Sessions orphaned *before* this change (including `session-fe64a5c0`) have no persisted intent and are unaffected — they still need one manual archive or the stale-episode path.
- Sticky entries live as long as their record; the ledger early-exit makes them inert after archiving, and the per-session dedupe plus 8-entry cap bounds growth.
- The change takes effect only after the user restarts the DSH service (host code); no restart is performed by this work.
