// @vitest-environment node
/**
 * 判据输出 (archive-seal-criteria-1205): the five-dimension `criteria[]` every
 * `analyzeSeal` verdict carries — the structured 预期/现状 table the archive
 * dialog renders verbatim (the tool owns every word; the UI interprets none).
 *
 * What is pinned here:
 *  ① five rows in wire order (readable → sentinel → endorsement → stale → era)
 *     on red / green / UNKNOWN fixtures, plus the invariant the contract
 *     states: a red verdict ⇔ at least one `fail` row, a green verdict ⇔ none;
 *  ② every `actual` is the reading taken **this run** (实读末行 / 事件数 /
 *     followUpCount / mtime) — a fixture change moves the text;
 *  ③ the pre-existing fields keep their exact semantics (checked by stripping
 *     the new field and comparing to the legacy whole-object shape).
 * @module tests/seal-criteria.spec
 */

import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { analyzeSeal, clearSealMemo, SENTINEL_ERA_START } from '../src/host/seal.ts'
import type { SealCheckResult, SealCriterion } from '../src/core/types.ts'
import { assistantMsg, createFakeHost, userMsg, writeTranscript, type FakeHost } from './fixtures.ts'

function dirOf(host: FakeHost, id: string): string {
  return join(host.home, 'sessions', '--Users-demo--', id.startsWith('session-') ? id.slice('session-'.length) : id)
}

/** A DONE claim with NO endorsement tail — a parse-level red, no git spawn. */
const BARE_DONE = '三刀全落。\n\n## ✅ 执行完成\nSAVE_STATUS=DONE'
const SAVE_NA = '本轮确认无产出。\n\n## ✅ 执行完成\nSAVE_STATUS=N_A'
const CLEAN_REPLY = '这是最后一条普通回复，不含任何保存信号。'

beforeEach(() => {
  clearSealMemo()
})

/** The five rows keyed by id, in wire order. */
function rows(result: SealCheckResult): Map<string, SealCriterion> {
  return new Map((result.criteria ?? []).map(criterion => [criterion.id, criterion]))
}

/** How many rows of this result read `fail`. */
function failCount(result: SealCheckResult): number {
  return (result.criteria ?? []).filter(criterion => criterion.state === 'fail').length
}

describe('① 五维判据齐 + 红绿不变量 (archive-seal-criteria-1205)', () => {
  const WIRE_ORDER = ['readable', 'sentinel', 'endorsement', 'stale', 'era'] as const

  it('绿档（N_A）五维齐、全部 pass/na，且 0 个 fail', () => {
    const host = createFakeHost()
    writeTranscript(host, 'session-a', [userMsg('收口'), assistantMsg(SAVE_NA)])
    const result = analyzeSeal('session-a', dirOf(host, 'session-a'))

    expect(result.verdict).toBe('N_A')
    expect(result.criteria).toHaveLength(5)
    expect(result.criteria?.map(criterion => criterion.id)).toEqual(WIRE_ORDER)
    expect(failCount(result)).toBe(0)
    // N_A 是零产出豁免：sentinel 命中为 pass、背书复算不适用为 na。
    expect(rows(result).get('sentinel')?.state).toBe('pass')
    expect(rows(result).get('endorsement')?.state).toBe('na')
  })

  it('红档（背书复算不过）至少 1 维 fail，且 fail 落在 endorsement', () => {
    const host = createFakeHost()
    writeTranscript(host, 'session-a', [userMsg('收口'), assistantMsg(BARE_DONE)])
    const result = analyzeSeal('session-a', dirOf(host, 'session-a'))

    expect(result.verdict).toBe('UNSEALED')
    expect(result.detail).toBe('no-endorsement')
    expect(failCount(result)).toBeGreaterThanOrEqual(1)
    expect(rows(result).get('endorsement')?.state).toBe('fail')
    expect(rows(result).get('readable')?.state).toBe('pass')
  })

  it('红档（save 痕迹无哨兵）fail 落在 sentinel 维', () => {
    const host = createFakeHost()
    writeTranscript(host, 'session-a', [
      userMsg('收口'),
      assistantMsg('正在跑 python scripts/git/save-status.py，稍后继续。\n保存状态：执行中'),
    ])
    const result = analyzeSeal('session-a', dirOf(host, 'session-a'))

    expect(result.verdict).toBe('UNSEALED')
    expect(failCount(result)).toBeGreaterThanOrEqual(1)
    expect(rows(result).get('sentinel')?.state).toBe('fail')
  })

  it('红档（sentinel-stale）fail 落在 stale 维、sentinel 维反而 pass', () => {
    const host = createFakeHost()
    writeTranscript(host, 'session-a', [
      userMsg('save'),
      assistantMsg('SAVE_STATUS=DONE'), // 哨兵落在这里
      userMsg('再帮我查一个东西'),
      assistantMsg(CLEAN_REPLY),
    ])
    const result = analyzeSeal('session-a', dirOf(host, 'session-a'))

    expect(result.verdict).toBe('UNSEALED')
    expect(result.detail).toBe('sentinel-stale')
    expect(result.followUpCount).toBe(2)
    expect(failCount(result)).toBe(1)
    expect(rows(result).get('stale')?.state).toBe('fail')
    expect(rows(result).get('sentinel')?.state).toBe('pass')
  })

  it('UNKNOWN（转录找不到）readable 判 fail，其余四维 na', () => {
    const result = analyzeSeal('session-missing', join(createFakeHost().home, 'sessions', '--Users-demo--', 'missing'))

    expect(result.verdict).toBe('UNKNOWN')
    expect(result.criteria).toHaveLength(5)
    expect(failCount(result)).toBeGreaterThanOrEqual(1)
    expect(rows(result).get('readable')?.state).toBe('fail')
    for (const id of ['sentinel', 'endorsement', 'stale', 'era'] as const) {
      expect(rows(result).get(id)?.state).toBe('na')
    }
  })

  it('UNKNOWN（空转录）与 UNKNOWN（解码失败）同样出五维、readable=fail', () => {
    const emptyHost = createFakeHost({ dirs: ['session-empty'] })
    const empty = analyzeSeal('session-empty', dirOf(emptyHost, 'session-empty'))
    expect(empty).toMatchObject({ verdict: 'UNKNOWN', detail: 'empty-transcript' })
    expect(empty.criteria).toHaveLength(5)
    expect(failCount(empty)).toBeGreaterThanOrEqual(1)
    expect(rows(empty).get('readable')?.state).toBe('fail')

    // A `session.jsonl` DIRECTORY: the file probe finds it, the read throws → decode-fail.
    const host = createFakeHost()
    const dir = dirOf(host, 'session-decode')
    mkdirSync(join(dir, 'session.jsonl'), { recursive: true })
    const decode = analyzeSeal('session-decode', dir)
    expect(decode).toMatchObject({ verdict: 'UNKNOWN', detail: 'decode-fail' })
    expect(decode.criteria).toHaveLength(5)
    expect(failCount(decode)).toBeGreaterThanOrEqual(1)
    expect(rows(decode).get('readable')?.state).toBe('fail')
  })

  it('不变量（任务书 §2）：红/UNKNOWN ⇔ ≥1 fail，绿 ⇔ 0 fail', () => {
    const host = createFakeHost()
    writeTranscript(host, 'session-red', [userMsg('收口'), assistantMsg(BARE_DONE)])
    writeTranscript(host, 'session-green', [userMsg('收口'), assistantMsg(SAVE_NA)])
    writeTranscript(host, 'session-neutral', [userMsg('hello'), assistantMsg(CLEAN_REPLY)])
    writeTranscript(host, 'session-stale', [assistantMsg('SAVE_STATUS=DONE'), userMsg('继续'), assistantMsg('后续聊')])
    writeTranscript(host, 'session-legacy', [userMsg('hello'), assistantMsg(CLEAN_REPLY)], {
      mtimeMs: SENTINEL_ERA_START - 86_400_000,
    })
    const red = ['session-red', 'session-stale']
    const green = ['session-green', 'session-neutral', 'session-legacy']

    for (const id of red) {
      const result = analyzeSeal(id, dirOf(host, id))
      expect(['UNSEALED', 'UNKNOWN'], `${id} 应落红档`).toContain(result.verdict)
      expect(failCount(result), `${id} 应至少 1 维 fail`).toBeGreaterThanOrEqual(1)
    }
    for (const id of green) {
      const result = analyzeSeal(id, dirOf(host, id))
      expect(['DONE', 'N_A', 'NEUTRAL', 'LEGACY'], `${id} 应落绿档`).toContain(result.verdict)
      expect(failCount(result), `${id} 绿档不得有 fail`).toBe(0)
    }
    for (const dir of [join(host.home, 'sessions', '--Users-demo--', 'missing'), dirOf(host, 'session-none')]) {
      const result = analyzeSeal('session-missing', dir)
      expect(result.verdict).toBe('UNKNOWN')
      expect(failCount(result)).toBeGreaterThanOrEqual(1)
    }
  })

  it('已知偏差：sentinel-pending 是 UNSEALED 但五维无 fail（判据映射按任务书字面）', () => {
    // 任务书 §2 五维映射把 PENDING 记作 sentinel=pass（决定性哨兵命中）、
    // endorsement=na（未达 DONE 不复算）、stale=na（无 DONE 续聊判据）——
    // 于是 sentinel-pending 这一红档 detail 不带 fail 行。不变量的
    // 「UNSEALED ⇔ ≥1 fail」在该 detail 上不成立，已在回报中如实上报待裁。
    const host = createFakeHost()
    writeTranscript(host, 'session-a', [userMsg('收口'), assistantMsg('还有两步。\nSAVE_STATUS=PENDING(2)')])
    const result = analyzeSeal('session-a', dirOf(host, 'session-a'))

    expect(result).toMatchObject({ verdict: 'UNSEALED', detail: 'sentinel-pending' })
    expect(rows(result).get('sentinel')?.state).toBe('pass')
    expect(rows(result).get('endorsement')?.state).toBe('na')
    expect(failCount(result)).toBe(0)
  })
})

describe('② actual 是判定当刻现算的读数', () => {
  it('末行一变，endorsement 的 actual 跟着变（且引用真实末行）', () => {
    const host = createFakeHost()
    writeTranscript(host, 'session-a', [userMsg('收口'), assistantMsg(BARE_DONE)])
    const before = analyzeSeal('session-a', dirOf(host, 'session-a'))
    const beforeRow = rows(before).get('endorsement')
    expect(beforeRow?.actual).toContain('SAVE_STATUS=DONE')
    expect(beforeRow?.actual).toContain('缺 commits=n/n')

    // When the fixture's last line grows a self-inconsistent commits cell
    const other = createFakeHost()
    writeTranscript(other, 'session-a', [
      userMsg('收口'),
      assistantMsg('三刀全落。\n\n## ✅ 执行完成\nSAVE_STATUS=DONE commits=5/5 hashes=deadbeef'),
    ])
    const after = analyzeSeal('session-a', dirOf(other, 'session-a'))
    const afterRow = rows(after).get('endorsement')

    // Then the 现状 quotes THAT line and that run's failure reason, never a canned string.
    expect(afterRow?.actual).toContain('commits=5/5')
    expect(afterRow?.actual).toContain('与 hashes= 清单长度 1 不符')
    expect(afterRow?.actual).not.toBe(beforeRow?.actual)
  })

  it('事件数一变，readable 的 actual 跟着变', () => {
    const few = createFakeHost()
    writeTranscript(few, 'session-a', [assistantMsg(CLEAN_REPLY)])
    const many = createFakeHost()
    writeTranscript(many, 'session-a', [
      userMsg('一'),
      assistantMsg(CLEAN_REPLY),
      userMsg('二'),
      assistantMsg(CLEAN_REPLY),
    ])

    expect(rows(analyzeSeal('session-a', dirOf(few, 'session-a'))).get('readable')?.actual).toContain('解码成功 · 1 事件')
    expect(rows(analyzeSeal('session-a', dirOf(many, 'session-a'))).get('readable')?.actual).toContain('解码成功 · 4 事件')
  })

  it('续聊数一变，stale 维的 actual 跟着变（followUpCount 同源）', () => {
    const two = createFakeHost()
    writeTranscript(two, 'session-a', [
      userMsg('save'),
      assistantMsg('SAVE_STATUS=DONE'), // 哨兵落在第 2 条
      userMsg('再帮我查一个东西'),
      assistantMsg('甲'), // 第 3、4 条 = 续聊 2
    ])
    const three = createFakeHost()
    writeTranscript(three, 'session-a', [
      userMsg('save'),
      assistantMsg('SAVE_STATUS=DONE'),
      userMsg('再帮我查一个东西'),
      assistantMsg('甲'),
      assistantMsg('乙'), // 续聊 3
    ])

    const twoResult = analyzeSeal('session-a', dirOf(two, 'session-a'))
    const threeResult = analyzeSeal('session-a', dirOf(three, 'session-a'))
    expect(twoResult.followUpCount).toBe(2)
    expect(rows(twoResult).get('stale')?.actual).toContain('哨兵行之后 2 条新消息')
    expect(rows(threeResult).get('stale')?.actual).toContain('哨兵行之后 3 条新消息')
    expect(rows(threeResult).get('stale')?.actual).not.toBe(rows(twoResult).get('stale')?.actual)
  })

  it('纪元一变，era 维的 actual 跟着变（mtime 现算）', () => {
    const modern = createFakeHost()
    writeTranscript(modern, 'session-a', [assistantMsg(CLEAN_REPLY)], { mtimeMs: SENTINEL_ERA_START + 86_400_000 })
    const legacy = createFakeHost()
    writeTranscript(legacy, 'session-a', [assistantMsg(CLEAN_REPLY)], { mtimeMs: SENTINEL_ERA_START - 86_400_000 })

    const modernRow = rows(analyzeSeal('session-a', dirOf(modern, 'session-a'))).get('era')
    const legacyRow = rows(analyzeSeal('session-a', dirOf(legacy, 'session-a'))).get('era')
    expect(modernRow).toMatchObject({ state: 'pass' })
    expect(modernRow?.actual).toContain('走现代严格规则')
    expect(legacyRow).toMatchObject({ state: 'na' })
    expect(legacyRow?.actual).toContain('LEGACY 默认放行')
    expect(modernRow?.actual).not.toBe(legacyRow?.actual)
  })

  it('判据文案单源：name/expected 与契约样例一致', () => {
    const host = createFakeHost()
    writeTranscript(host, 'session-a', [userMsg('收口'), assistantMsg(BARE_DONE)])
    const result = analyzeSeal('session-a', dirOf(host, 'session-a'))
    const endorsement = rows(result).get('endorsement')

    expect(endorsement?.name).toBe('背书行形态与复算（一票否决）')
    expect(endorsement?.expected).toBe(
      '背书行七格齐全 SAVE_STATUS=DONE repo=<仓路径|仓A+仓B> commits=n/n pushedBranch=n/n merged=n/n pushedMain=n/n auditCleaned=yes dirty=0 repos=n/n hashes=<h1>,<h2>,…，且每个 hash 在关联仓 cat-file -e 存在、branch -r --contains 可达',
    )
    expect(rows(result).get('readable')?.name).toBe('转录可解')
    expect(rows(result).get('stale')?.name).toBe('DONE 之后零续聊')
    // tally 不发：判据表里没有「几维/几通过」字段，由调用方数 state。
    expect(Object.keys(endorsement ?? {})).toEqual(['id', 'name', 'expected', 'actual', 'state'])
  })
})

describe('③ 老读法回归：既有字段语义零变化', () => {
  it('摘掉 criteria 后，对象与 pre-criteria 的整包形状逐字一致', () => {
    const host = createFakeHost()
    writeTranscript(host, 'session-a', [
      userMsg('save'),
      assistantMsg('SAVE_STATUS=DONE'), // 哨兵落在第 2 条
      userMsg('继续'),
      assistantMsg('甲'), // 续聊 2
    ])
    const result = analyzeSeal('session-a', dirOf(host, 'session-a'))
    const { criteria, ...legacy } = result

    expect(criteria).toHaveLength(5)
    expect(legacy).toEqual({
      id: 'session-a',
      verdict: 'UNSEALED',
      detail: 'sentinel-stale',
      followUpCount: 2,
      lastLine: expect.any(String),
    })
  })

  it('UNKNOWN 也带 criteria（fail 在 readable），既有 verdict/detail 不动', () => {
    const result = analyzeSeal('session-a', undefined)
    const { criteria, ...legacy } = result

    expect(legacy).toEqual({ id: 'session-a', verdict: 'UNKNOWN', detail: 'transcript-not-found' })
    expect(criteria).toHaveLength(5)
  })
})
