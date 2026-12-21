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
  // 返工·行尾三态下拉 (freeze-master-switch-1128; 判据源 = 用户 2026-11-27
  // session-fd4344b5 L3468 原话 + 2026-11-29 三态定义重申, date 实读)。
  'fsm.tri.label': '冻结三态控制',
  'fsm.tri.auto': '自动托管',
  'fsm.tri.humanFreeze': '人冻',
  'fsm.tri.humanThaw': '人解',
  'fsm.tri.autoDesc': '机器按规则该冻冻该醒醒，每会话独立决策（默认）',
  'fsm.tri.humanFreezeDesc': '永久冻结，不自动解冻，除非人工改回托管或人解',
  'fsm.tri.humanThawDesc': '解冻并永久豁免冻结，除非人工改回托管或人冻',
  'fsm.tri.hint': '本卡只读 · 切态请用会话行右侧的三态下拉',
  // 分体交互 (session-row-build-1202 §七): 点字形=唤醒、点箭头=菜单。
  'fsm.tri.menuLabel': '档位菜单',
  'fsm.tri.wake': '菜单选「人解」唤醒',
  'fsm.frozen.fail': '操作失败',
} as const

export const en = {
  'fsm.frozen': 'Frozen',
  'fsm.locked': 'Locked',
  'fsm.freeze.reason': 'Freeze reason',
  'fsm.frozen.readonly': 'Session frozen · read-only snapshot',
  'fsm.frozen.wake': 'Wake: prerequisite terminal / quota free (two triggers, auto-thaw)',
  // 返工·行尾三态下拉 (freeze-master-switch-1128).
  'fsm.tri.label': 'Freeze three-state control',
  'fsm.tri.auto': 'Auto',
  'fsm.tri.humanFreeze': 'Human-freeze',
  'fsm.tri.humanThaw': 'Human-thaw',
  'fsm.tri.autoDesc': 'The machine freezes/thaws by rule, per session (default)',
  'fsm.tri.humanFreezeDesc': 'Frozen permanently; no auto-thaw until a human switches it',
  'fsm.tri.humanThawDesc': 'Thawed and exempt from freezing until a human switches it',
  'fsm.tri.hint': 'Read-only card · switch state from the row-end three-state dropdown',
  // 整钮下拉 (2026-12-03 第二轮返工, §七 分体热区退役): click = menu; wake lives in the menu's Human-thaw item.
  'fsm.tri.menuLabel': 'Gear menu',
  'fsm.tri.wake': 'Pick Human-thaw in the menu to wake',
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
