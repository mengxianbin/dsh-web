import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-commands'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-workspace'
import { join } from 'node:path'
import z from 'schemastery'
import { mountOnce } from './mount-once.ts'
import { resolveDshHome } from './dsh-home.ts'
import { afterGrace, bootTrace } from './host/boot-slack.ts'
import { defaultStorePaths, FileBindingStore } from './host/bindings.ts'
import { AttentionLedger, createExtensionAttentionStore, type AttentionRegistry } from './host/attention.ts'
import { defaultLegacyAttentionPath } from './host/legacy-attention.ts'
import { createClassProjection } from './host/class-projection.ts'
import { makeDispatchRoutes, makeSessionSendRoute, makeSessionStopRoute, type DispatchSessionApi } from './host/routes.ts'
import { readNativeLiveGate } from './host/native-live-gate.ts'
import { TaskbotBossGate } from './host/boss-gate.ts'
import { SteerAckTracker } from './host/steer-ack.ts'

export const name = 'dsh-session-dispatch'
export const inject = ['webServer', 'sessionController', 'workspaceRegistry']

/** Plugin config, validated by the same-named schemastery schema. */
export interface Config {
  /** Master switch for the dispatch routes (default true). */
  enabled?: boolean
}

export const Config: z<Config> = z.object({
  enabled: z.boolean().default(true),
})

/**
 * Pure-REST session dispatch: `POST /api/session-dispatch` creates a Session
 * pinned to a named Workspace through the Host's own session service and
 * queues its first prompt, answering `{ ok: true, sessionId }`. A dispatch
 * that carries an opaque `taskRef` is refused with 409 while that taskRef
 * still has a live session (native `GET /api/session.query` live row first,
 * then the quick ledger's live-binding regression gate); the quick ledger
 * (`$DSH_HOME/dispatch-bindings.json`) lost its writer with
 * bindings-writer-drop-1203 — dispatch appends no row — and its bindings
 * read endpoint was removed by bindings-retire-consumers-1202 (consumers
 * read the native `GET /api/session.query` face instead).
 * `POST /api/session-send` delivers one prompt onto an existing Session:
 * `queue` (the default, the pre-field wire semantic) waits for the current
 * turn, `steer` injects at the current turn's next step boundary (idle or
 * stopped Sessions keep the wake-turn path). Every delivered `steer` is
 * ACK-tracked from delivery to the model's first response as one structured
 * `[steer-ack]` line. `POST /api/session-stop` cancels an existing
 * Session's active turn — the pending inbox survives, so the Session can be
 * woken again through session-send — and logs one structured audit line for
 * the optional caller-supplied `actor` (audit-only, never steering). Every dispatch also declares its `sessionClass`
 * (`human` default; `bot-boss` for bot duty sessions; `bot-worker` for
 * bot-dispatched task work; the legacy `bot` spelling normalizes to
 * `bot-worker`) into the Session's own extension area (`extensions.attention`,
 * written through `sessionController.updateExtensions` and persisted as the
 * session's `state.json` — session-attention-ext-1228; the device-level
 * account is retired by a one-time boot migration), and no pin default is
 * applied anywhere (the default-pin leg retired with that account, user
 * ruling 2026-12-28: "UI pin 已废"). Every persisted class is additionally folded into the
 * `sessionClass` Session projection (live appends through the ledger seam, a
 * boot backfill for Sessions that predate the record), so the value rides
 * `SessionSummary.projectionValues` — the list channel the hover card reads. Routes are loopback-fenced; the browser roster is
 * untouched (host-only package).
 */
export const apply = mountOnce('dsh-session-dispatch', (ctx: Context, config?: Config): void => {
  if (Config(config).enabled === false) return
  ctx.effect(() => {
    const dshHome = resolveDshHome()
    const store = new FileBindingStore(defaultStorePaths(dshHome))
    // The `sessionClass` fold (sessionclass-summary-channel-1127): every
    // ledger write pushes the class onto the live Session's log, and the
    // boot backfill mirrors the recorded classes onto cold Sessions so the
    // hover line reads the list snapshot on the same channel as the id.
    const classProjection = createClassProjection(ctx)
    // Mount first: the backfill below must see the unit registered, or a
    // cold refold would write a checkpoint without the `sessionClass` row.
    const projectionMounted = classProjection.mount()
    // The extension-area store (session-attention-ext-1228): batch reads over
    // the loopback `session.query` row face (S0 normalized `row.extensions`),
    // writes through the Host's `sessionController.updateExtensions` merge
    // port — the same port the handoff state rides; harness
    // `commands.ts updateExtensions` persists it as the session's sidecar
    // `state.json` through the single-writer `persistence.writeState`.
    const sessionFace = ctx.sessionController as unknown as {
      updateExtensions?: (request: { readonly sessionId: string; readonly extensions: Record<string, string> }) => unknown | Promise<unknown>
    }
    const attentionStore = createExtensionAttentionStore({
      getOrigin: () => {
        try {
          const webServer = ctx.webServer as unknown as { getOrigin?: () => string }
          return typeof webServer.getOrigin === 'function' ? webServer.getOrigin() : undefined
        } catch {
          return undefined
        }
      },
      updateExtensions: (request) => {
        if (typeof sessionFace.updateExtensions !== 'function') {
          // Loud at the write, never a silent skip: a record the read face
          // could never see would be worthless (same stance as handoff-state).
          throw new Error('dsh-session-dispatch: host exposes no sessionController.updateExtensions (attention record cannot be persisted)')
        }
        return sessionFace.updateExtensions(request)
      },
    })
    const attention = new AttentionLedger({
      // Structural view of the Host registry: the real registry brands its
      // SessionId, which the ledger accepts as plain strings (same cast
      // convention as the session controller below).
      registry: ctx.workspaceRegistry as unknown as AttentionRegistry,
      store: attentionStore,
      onClassSettled: (sessionId, sessionClass) => classProjection.syncById(sessionId, sessionClass),
    })
    // Boot order on the grace window: 存量迁移 first (the retired account's
    // live-member records land in their Sessions, then the file is renamed
    // out of service), THEN the startup pass — so the pass never
    // re-classifies a migrated member as human. Fail-open: the per-session
    // triggers below still cover anything the pass could not settle.
    // The backfill rides the same chain: after the pass settles the records
    // and the fold is mounted, mirror every recorded class into its Session
    // log (fast-path skip per Session; per-Session fail-open; quiet when the
    // profile serves no persistence/cache services).
    // restart-frame-lag A案: the boot passes ride the grace window — the port
    // and the first user queries are served before the cold-read storm runs.
    void afterGrace(async () => {
      const startedAt = Date.now()
      await attention.migrateLegacy(defaultLegacyAttentionPath(dshHome))
        .then((result) => {
          if (result.kind !== 'absent') {
            console.log(`[session-attention] legacy account ${result.kind}: migrated=${String(result.migrated)} kept=${String(result.kept)} dropped=${String(result.dropped)} unresolved=${String(result.unresolved)}`)
          }
        })
        .catch(() => {})
      await attention.startupPass().catch(() => {})
      await projectionMounted
      const classes = await attention.classes().catch(() => undefined)
      bootTrace('attention-startup', startedAt)
      if (classes !== undefined) await classProjection.backfill(classes).catch(() => {})
    })
    // Structural view of the Host session service: the real controller
    // brands requestId/sessionId, which the routes mint as plain strings.
    const sessions = ctx.sessionController as unknown as DispatchSessionApi
    // ACK bookkeeping for delivered steers: the route records delivery, the
    // session/event stream below supplies injection + first response.
    const steerAck = new SteerAckTracker()
    const routes = [
      ...makeDispatchRoutes({
        sessions,
        workspaces: ctx.workspaceRegistry,
        // The permission pin is optional: composed only when the profile mounts
        // the agent registry and the slash-command registry.
        agents: ctx.get('agents'),
        commands: ctx.get('commands'),
        // The quick ledger: taskRef bindings + the 409 dedupe gate.
        bindings: store,
        // The attention records: sessionClass into each Session's extension area.
        attention,
        // Boss gate + halt wake (dispatch-gate-halt-wake-1121): reads the
        // taskbot checkpoint ($DSH_HOME/taskbot-state.json — same file the
        // SKILL in-position reading and the watchdog use), refuses bot-worker
        // dispatches while a stale halt wedge is provable, and clears a
        // leftover halt so the self-heal chain re-arms.
        bossGate: new TaskbotBossGate({ statePath: join(dshHome, 'taskbot-state.json') }),
        // 闸① 409 防双跑 (fsm-retire L8b 批3a 换源): native
        // `GET /api/session.query?meta.taskRef=` 活行 —— 判据继承
        // fsm-rebind-1126「会话在场」, 读源随 FSM 包退役换原生面; 合成锚 (no '#')
        // 与 bot-boss 派发照旧豁免不进闸 (boss 轮换不被拦)。
        liveGate: readNativeLiveGate,
      }),
      // Delivery onto an existing Session: queue by default, steer on request.
      makeSessionSendRoute({ sessions }, { steerAck }),
      // Turn cancellation on an existing Session: inbox-preserving abort.
      makeSessionStopRoute({ sessions }),
    ]
    const disposers = routes.map((route) => ctx.webServer.register({ ...route, auth: 'anonymous' }))
    // C leg 退役 (fsm-retire L8b 批3a): host-side turn/end FSM entry
    // (fsm-turnend-wire-1126 §3.3) 走随 FSM 包死 —— 其唯一职责 = 每轮 end
    // 把绑定 taskRef 入机/推进 FSM 记录, 记录面没了职责即消; 原生读层
    // (makeNativeTaskRefResolver) 与 seam 装配一并摘。
    // First real user message is the classification fallback: a Session the
    // startup pass and its dispatch never covered (created in the UI mid-run)
    // gets the human default here. The membership gate lives in the ledger,
    // so subagent children, side threads, and forks are never recorded.
    const disposeEvents = ctx.on('session/event', (session, event) => {
      // ACK pairing runs first and is fail-open inside the tracker; it must
      // not be skipped by the attention gate below.
      steerAck.observe(String(session.id), event)
      if (event.type !== 'user/message') return
      if (event.data.source.kind !== 'user') return
      void attention.ensureFirstMessage(String(session.id)).catch(() => {})
    })
    return () => {
      classProjection.dispose()
      disposeEvents()
      for (const dispose of disposers) {
        try {
          dispose()
        } catch {
          // Route fiber already gone during shutdown.
        }
      }
    }
  }, 'dsh-session-dispatch: routes')
})
