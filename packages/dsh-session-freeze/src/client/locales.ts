/**
 * Locale dictionaries for the freeze client bundle (zh + en). Copy is
 * registered under the `dsh-session-freeze` namespace (L8b 批3d: renamed
 * from `dsh-task-fsm` — the fsm host and its roster row die in 批4, and a
 * repo-wide grep showed zero external readers of the old namespace); unknown
 * languages fall back to zh (document-language fallback kept in the
 * components' `t` shim).
 *
 * Dead keys removed with the record face (L8b 批3d, core-fact-8):
 * `fsm.tier.*` (queue badge), `fsm.what|why|who|next` (four-piece dl) and
 * `fsm.frozen.state` (task-state line) — zh/en kept symmetric.
 * @module dsh-session-freeze/client/locales
 */

export const NS = 'dsh-session-freeze'

export const zh = {
  'fsm.frozen': '已冻结',
  'fsm.locked': '已锁定',
  'fsm.freeze.reason': '冻结原因',
  'fsm.frozen.readonly': '会话已冻结 · 只读快照（不解冻）',
  // 卡片信息行 (frozen-open-1123 原卡内容; 2026-11-29 返工保留 — 它答「机器
  // 何时自动醒」, 非动作; 动作全在行尾三态下拉)。
  'fsm.frozen.wake': '唤醒：前置终态到达 / 配额空（两触发自动解冻）',
  // 行尾权限双灯 (row-perm-triaxis-1221 §二.4 form A 壳灯, 2026-12-21 采纳;
  // 判据源 = 用户原话「采纳 壳灯 A 案」): 左灯 = 冻结权限, 右灯 = 归档权限,
  // 菜单 = 2 个可勾选开关项 (EN 日常界面). 三态旧键 (auto/humanFreeze/
  // humanThaw/*Desc/wake) 随动作即置态退役.
  'fsm.tri.label': '行尾权限',
  'fsm.tri.freeze': '冻结托管',
  'fsm.tri.freezeDesc': '机器按规则冻/解 · 关 = 机器永不触碰',
  'fsm.tri.archive': '归档托管',
  'fsm.tri.archiveDesc': '终态自动归档 · 关 = 等人工',
  'fsm.tri.on': '开',
  'fsm.tri.off': '关',
  'fsm.tri.unknown': '未知',
  'fsm.tri.hint': '本卡只读 · 切态请用会话行右侧的权限钮',
  'fsm.tri.menuLabel': '档位菜单',
  'fsm.frozen.fail': '操作失败',
} as const

export const en = {
  'fsm.frozen': 'Frozen',
  'fsm.locked': 'Locked',
  'fsm.freeze.reason': 'Freeze reason',
  'fsm.frozen.readonly': 'Session frozen · read-only snapshot',
  'fsm.frozen.wake': 'Wake: prerequisite terminal / quota free (two triggers, auto-thaw)',
  // 行尾权限双灯 (row-perm-triaxis-1221, form A 壳灯): EN = daily UI language
  // for this face (menu item names + descriptions ship EN-first).
  'fsm.tri.label': 'Row permissions',
  'fsm.tri.freeze': 'Managed freeze',
  'fsm.tri.freezeDesc': 'Machine freezes/thaws by rule · off = machine never touches',
  'fsm.tri.archive': 'Managed archive',
  'fsm.tri.archiveDesc': 'Auto-archive at terminal state · off = wait for a human',
  'fsm.tri.on': 'on',
  'fsm.tri.off': 'off',
  'fsm.tri.unknown': 'unknown',
  'fsm.tri.hint': 'Read-only card · switch from the row-end permission button',
  'fsm.tri.menuLabel': 'Gear menu',
  'fsm.frozen.fail': 'Action failed',
} as const

export type FsmKey = keyof typeof zh

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** dsh-session-freeze UI copy. */
    'dsh-session-freeze': FsmKey
  }
}

let runtimeTranslate: ((key: FsmKey) => string) | undefined

/** Install the locale-bound translator (ctx.locale.bind(NS)); keeps zh fallback. */
export function setRuntimeTranslate(fn: (key: string) => string): void {
  runtimeTranslate = fn as (key: FsmKey) => string
}

/** Translate one key through the bound locale, falling back to the zh dictionary. */
export function t(key: FsmKey): string {
  try {
    const bound = runtimeTranslate?.(key)
    if (typeof bound === 'string' && bound !== '' && bound !== key) return bound
  } catch {
    // Locale service absent — fall through to the zh dictionary.
  }
  return zh[key]
}
