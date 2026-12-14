/**
 * Client-side read of the user-facing "Side card" preferences. The host owns
 * the namespace through the settings seam (in-process); the DSH settings RPC
 * domain only serves allowlisted namespaces to configuration clients, so the
 * client reads and writes THIS namespace through the plugin's own fenced
 * /sidebar routes instead (api.settingsGet/settingsUpdate). Any failure
 * (route rejected, namespace absent, a field of the wrong type, a value out
 * of the contract range) falls back to the schema defaults — the side card
 * must keep working exactly as composed when the settings surface is missing.
 */
import type { api } from './api.ts'
import {
  EXPLORER_EXCLUDE_DEFAULTS,
  SIDEBAR_PREFS_DEFAULTS,
  type SidebarPrefs,
} from '../prefs-shared.ts'

export {
  EXPLORER_EXCLUDE_DEFAULTS,
  SIDEBAR_PREFS_DEFAULTS,
}
export type { SidebarPrefs }

/** The settings wire face the preferences need (a subset of the plugin api). */
export type SidebarSettingsClient = Pick<typeof api, 'settingsGet' | 'settingsUpdate'>

/** Validate one raw resolved value into {@link SidebarPrefs}. Used for the
 * settings.get payload AND the settings.update response (both carry the
 * layered resolved value); any malformed field falls back to its default.
 * @param value - the raw resolved section from the settings wire.
 * @returns validated prefs (always well-formed).
 */
export function parsePrefs(value: unknown): SidebarPrefs {
  if (value === null || typeof value !== 'object') return { ...SIDEBAR_PREFS_DEFAULTS }
  const record = value as Record<string, unknown>
  // The result is built from DECLARED fields only, so a key this release no
  // longer has — the retired title-bar compatibility set (`titleBarScheme` /
  // `titleBarPresetId` / `titleBarCompat` / `titleBarStripPx`), a legacy
  // `workspaceFence` — is dropped here instead of reaching the UI. The host
  // schema passes unknown keys through untouched (config.ts); this is the
  // typed face that makes them inert.
  return {
    autoOpenSubagent: typeof record.autoOpenSubagent === 'boolean'
      ? record.autoOpenSubagent
      : SIDEBAR_PREFS_DEFAULTS.autoOpenSubagent,
    autoOpenJobs: typeof record.autoOpenJobs === 'boolean'
      ? record.autoOpenJobs
      : SIDEBAR_PREFS_DEFAULTS.autoOpenJobs,
    tasksViewMode: record.tasksViewMode === 'tree' || record.tasksViewMode === 'graph'
      ? record.tasksViewMode
      : SIDEBAR_PREFS_DEFAULTS.tasksViewMode,
    tasksAutoFoldSettled: typeof record.tasksAutoFoldSettled === 'boolean'
      ? record.tasksAutoFoldSettled
      : SIDEBAR_PREFS_DEFAULTS.tasksAutoFoldSettled,
    tasksAutoFoldBranches: typeof record.tasksAutoFoldBranches === 'boolean'
      ? record.tasksAutoFoldBranches
      : SIDEBAR_PREFS_DEFAULTS.tasksAutoFoldBranches,
    tasksAutoFoldIdle: typeof record.tasksAutoFoldIdle === 'boolean'
      ? record.tasksAutoFoldIdle
      : SIDEBAR_PREFS_DEFAULTS.tasksAutoFoldIdle,
    jobsAutoCollapse: typeof record.jobsAutoCollapse === 'boolean'
      ? record.jobsAutoCollapse
      : SIDEBAR_PREFS_DEFAULTS.jobsAutoCollapse,
    mobileNoAutoOpen: typeof record.mobileNoAutoOpen === 'boolean'
      ? record.mobileNoAutoOpen
      : SIDEBAR_PREFS_DEFAULTS.mobileNoAutoOpen,
    mobileDefaultTree: typeof record.mobileDefaultTree === 'boolean'
      ? record.mobileDefaultTree
      : SIDEBAR_PREFS_DEFAULTS.mobileDefaultTree,
    agentOpenTools: typeof record.agentOpenTools === 'boolean'
      ? record.agentOpenTools
      : SIDEBAR_PREFS_DEFAULTS.agentOpenTools,
    editorExplorer: typeof record.editorExplorer === 'boolean'
      ? record.editorExplorer
      : SIDEBAR_PREFS_DEFAULTS.editorExplorer,
    editorGitGutter: typeof record.editorGitGutter === 'boolean'
      ? record.editorGitGutter
      : SIDEBAR_PREFS_DEFAULTS.editorGitGutter,
    explorerExclude: stringArrayOf(record.explorerExclude),
    customCss: typeof record.customCss === 'string'
      ? record.customCss
      : SIDEBAR_PREFS_DEFAULTS.customCss,
    htmlViewerNoSandbox: typeof record.htmlViewerNoSandbox === 'boolean'
      ? record.htmlViewerNoSandbox
      : SIDEBAR_PREFS_DEFAULTS.htmlViewerNoSandbox,
    htmlViewerDefaultUnsafe: typeof record.htmlViewerDefaultUnsafe === 'boolean'
      ? record.htmlViewerDefaultUnsafe
      : SIDEBAR_PREFS_DEFAULTS.htmlViewerDefaultUnsafe,
    tabsEnabled: booleanMapOf(record.tabsEnabled),
    viewersEnabled: booleanMapOf(record.viewersEnabled),
    pluginSettings: pluginSettingsMapOf(record.pluginSettings),
  }
}

/**
 * Validate the plugin-owned settings map (v0.12.0+): `{ descriptorId: { key:
 * value } }`, nested open maps. Any non-object value (or a malformed whole)
 * falls back to the empty map — the schema defaults already guard the wire
 * shape, this is the client's second line.
 */
function pluginSettingsMapOf(value: unknown): Record<string, Record<string, unknown>> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {}
  const out: Record<string, Record<string, unknown>> = {}
  for (const [id, blob] of Object.entries(value as Record<string, unknown>)) {
    if (blob !== null && typeof blob === 'object' && !Array.isArray(blob)) {
      out[id] = blob as Record<string, unknown>
    }
  }
  return out
}

/**
 * Validate the exclude-pattern list: a JSON array whose string entries
 * survive (trimmed; blanks dropped). Anything else falls back to the stock
 * list — the schema defaults already guard the wire shape, this is the
 * client's second line.
 */
function stringArrayOf(value: unknown): string[] {
  if (!Array.isArray(value)) return [...EXPLORER_EXCLUDE_DEFAULTS]
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (trimmed !== '') out.push(trimmed)
  }
  return out
}

/**
 * Validate one enable-switch map (per-tab / per-viewer). Only boolean values
 * survive; a non-object or a non-boolean entry falls back to the empty map /
 * drops the entry — an absent key means the feature stays enabled.
 */
function booleanMapOf(value: unknown): Record<string, boolean> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {}
  const out: Record<string, boolean> = {}
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (typeof item === 'boolean') out[key] = item
  }
  return out
}

/**
 * Read the resolved side card preferences through the plugin's settings route.
 * @param settings - the settings wire face (the plugin api by default).
 * @returns validated prefs, or the schema defaults when the route rejects,
 * the namespace is absent, or a stored value violates the contract.
 */
export async function loadPrefs(settings: SidebarSettingsClient): Promise<SidebarPrefs> {
  try {
    const view = await settings.settingsGet()
    return parsePrefs(view.value)
  } catch {
    // Transport/fence rejection or a malformed response: keep the defaults.
    return { ...SIDEBAR_PREFS_DEFAULTS }
  }
}

/**
 * Read the external-disable flag from the same settings route: the
 * dsh-web-ui family's aionui-panel provider choice. True only when the host
 * resolved `aionui-panel.rightPanel` to 'aionui-panel' — while true the
 * sidebar must not mount (the two right panels are mutually exclusive). Any
 * failure (route rejected, aionui absent, malformed response) reads false,
 * so a missing family never hides the sidebar.
 * @param settings - the settings wire face (the plugin api by default).
 * @returns the external-disable flag (false on any failure).
 */
export async function loadExternalDisable(settings: SidebarSettingsClient): Promise<boolean> {
  try {
    const view = await settings.settingsGet()
    return view.externalDisable === true
  } catch {
    return false
  }
}

/** The boot decision both the prefs and the external-disable flag need:
 *  ONE settings fetch answers both (the boot path used to await
 *  {@link loadPrefs} and {@link loadExternalDisable} serially — two round
 *  trips of the same document before the first paint, and the second had no
 *  timeout, so a stalled wire could keep the sidebar unmounted forever). */
export interface BootDecision {
  prefs: SidebarPrefs
  suspended: boolean
}

/**
 * The decision a store holds BEFORE any settings answer has landed: the schema
 * defaults with every behaviour-ENABLING switch off.
 *
 * The schema ships both auto-open switches ON, so a store seeded with the raw
 * defaults means a settings read that fails — or that outruns its first-paint
 * budget — silently RE-ARMS them. That is the relapse where 「任务管理」 pops out
 * on its own again right after the reader turned 「检测到子代理时自动激活」 off:
 * the configured document still says false, but the store never saw it. A read
 * that never answers therefore leaves the switches where the reader put them,
 * and the next real answer — in time or late — replaces this whole object.
 */
export const UNCONFIRMED_BOOT_DECISION: BootDecision = {
  prefs: { ...SIDEBAR_PREFS_DEFAULTS, autoOpenSubagent: false, autoOpenJobs: false },
  suspended: false,
}

/**
 * Read the boot decision, or `null` when the route could not be read at all.
 *
 * A FAILED read deliberately answers null rather than the schema defaults: the
 * caller knows whether it has ever held a real answer, and "unknown" must never
 * be mistaken for "the reader never chose" — the two differ exactly in whether
 * a reader's own `false` survives the failure. A SUCCESSFUL read of a document
 * that is absent or malformed still falls back to the schema defaults inside
 * {@link parsePrefs}, because there the reader really never chose.
 * @param settings - the settings wire face (the plugin api by default).
 * @returns the decision, or null when the settings route rejected.
 */
export async function loadBootDecision(settings: SidebarSettingsClient): Promise<BootDecision | null> {
  try {
    const view = await settings.settingsGet()
    return { prefs: parsePrefs(view.value), suspended: view.externalDisable === true }
  } catch {
    return null
  }
}

/** The first-paint budget for the boot settings read. A cold start or a slow
 *  host / LAN can push the route past this; the sidebar still paints on the
 *  store's current prefs, and {@link awaitBootDecision} adopts the eventual
 *  answer late. */
const BOOT_DECISION_TIMEOUT_MS = 2000

/**
 * Resolve the boot decision within `timeoutMs`, and when the settings route
 * misses that budget, keep watching the SAME read so its answer is still
 * applied late. A timed-out boot must not strand the store on its starting
 * prefs forever: the store's `settings/document-updated` path fires on a
 * DOCUMENT change, not on a late read, so the answer would otherwise wait for
 * the next settings write to land (#1159).
 *
 * `loadBootDecision` answers null instead of rejecting, so only the
 * late-resolving case needs a continuation. `onLate` runs at most once, and
 * only when the timeout won the race — never after an in-time answer. The
 * caller still owns its liveness / supersession checks (a disposed fiber, or a
 * newer settings update that already applied — see the generation guard in
 * ./index.tsx).
 * @param settings - the settings wire face (the plugin api by default).
 * @param onLate - receives the answer that landed after the timeout.
 * @param timeoutMs - the first-paint budget in milliseconds.
 * @returns the in-time decision, or null when the timeout won the race.
 */
export async function awaitBootDecision(
  settings: SidebarSettingsClient,
  onLate: (decision: BootDecision) => void,
  timeoutMs: number = BOOT_DECISION_TIMEOUT_MS,
): Promise<BootDecision | null> {
  const read = loadBootDecision(settings)
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs)
  })
  const decision = await Promise.race([read, timeout])
  clearTimeout(timer)
  if (decision !== null) return decision
  // The budget expired: the caller paints on the store's current prefs, and
  // this continuation adopts the same read's answer when it lands.
  void read.then((late) => { if (late !== null) onLate(late) })
  return null
}
