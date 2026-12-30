import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

/**
 * Cross-repo heavy-io gate wiring (dshweb-manual-gate-1108, 立 2026-11-08 · 落 2026-11-13).
 *
 * dsh-web has no local gate copy on purpose (single source, plan A): the two
 * `heavy:*` entries invoke the harness gate script by absolute path through the
 * harness-owned tsx CLI — the same cross-repo form the auto-build watchdog uses
 * (`scripts/dsh/build-watchdog.py` in m-note: `node <tsx cli.mjs> <gate.ts> …`),
 * because neither the dsh-web session PATH nor this repo ships a tsx binary.
 * The absolute paths are an accepted machine binding of that decision.
 *
 * These assertions pin (a) both entry texts byte-for-byte and (b) the inner
 * command of each wrapper (`pnpm build`; the test side = the four stage keys
 * auto-build-check-split-1201 扩面④ split `pnpm test` into — one gate hold per
 * stage so a red-floor hold stays inside the floor-tier kill window) so a
 * future edit can neither drop the gates nor silently rewrite the wrapped
 * commands — the same wiring/reverse-assertion pattern as harness
 * `heavy-io-gate.spec.ts`. They are pure string checks, so CI runners without
 * D:/tech still pass them.
 */
const GATE_PREFIX = 'node "D:/tech/deepseek-harness/node_modules/tsx/dist/cli.mjs" "D:/tech/deepseek-harness/scripts/heavy-io-gate.ts"'

const { scripts } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))

test('heavy:build wraps the literal `pnpm build` with the harness heavy-io gate', () => {
  assert.equal(scripts['heavy:build'], `${GATE_PREFIX} "pnpm build"`)
})

test('heavy:test gates every test stage with the harness heavy-io gate (one hold per stage)', () => {
  const gated = (stage) => `${GATE_PREFIX} "pnpm run ${stage}"`
  const stages = [
    'test:stage-rest',
    'test:stage-pack-1',
    'test:stage-pack-2',
    'test:stage-sidebar-1',
    'test:stage-sidebar-2',
    'test:stage-sidebar-3',
  ]
  assert.equal(scripts['heavy:test'], stages.map(gated).join(' && '))
})

test('pre-existing build script text stays byte-identical (load-bearing key)', () => {
  assert.equal(scripts.build, 'node scripts/build-stamp.mjs run -- "pnpm -r build"')
})

test('test points at the gated stage chain (heavy-test-split-1202 接闸)', () => {
  // 改指孪生：`test` 原为 6 段裸串链（auto-build-check-split-1201 扩面④ 的分批设计
  // 不动），本单只把它接到既有 heavy:test 孪生上——每段仍各自持闸、逐段放锁重排，
  // 分批设计与测试文件零改动。
  assert.equal(scripts.test, 'pnpm run heavy:test')
})

test('typecheck wraps `pnpm -r typecheck` with the harness heavy-io gate (heavy-bareface-gate-1202 接闸)', () => {
  // 裸面接闸①：typecheck 原为裸 `pnpm -r typecheck`（矩阵20 会判 io-blocked），
  // 本单接成与 heavy:* 同形的跨仓闸包装；inner 保持原字节不动。
  assert.equal(scripts.typecheck, `${GATE_PREFIX} "pnpm -r typecheck"`)
})
