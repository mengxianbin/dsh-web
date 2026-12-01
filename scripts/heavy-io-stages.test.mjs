// Sidecar stage-table contract (dshweb-stage-split-1202): the table is what
// the heavy-io gate discovers from cwd, so two silent drifts must fail loud —
// the pattern no longer pinning the linked leg's literal `pnpm build`, and a
// stage cmd pointing at a root script that no longer exists.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const table = JSON.parse(readFileSync(new URL('./heavy-io-stages.json', import.meta.url), 'utf8'))
const rootScripts = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).scripts
const entry = table.entries.find(candidate => candidate.id === 'dsh-web-build-split')

test('the dsh-web-build-split entry exists with its two dependency waves', () => {
  assert.ok(entry, 'entry dsh-web-build-split present')
  assert.equal(entry.stages.length, 2)
  assert.deepEqual(entry.stages.map(stage => stage.name), ['packages', 'aggregate'])
})

test('the pattern pins the linked-leg literal `pnpm build` and nothing broader', () => {
  const pattern = new RegExp(entry.pattern)
  assert.ok(pattern.test('pnpm build'), 'literal `pnpm build` matches')
  assert.ok(!pattern.test('pnpm test'), '`pnpm test` must not match')
  assert.ok(!pattern.test('pnpm run build:stage-packages'), 'stage script keys must not match')
  assert.ok(!pattern.test('pnpm -r build'), 'the inner recursive form must not match')
})

test('every stage cmd is an existing root build:* script', () => {
  for (const stage of entry.stages) {
    const match = /^pnpm run ([\w:-]+)$/.exec(stage.cmd)
    assert.ok(match, `stage cmd is a bare pnpm run key: ${stage.cmd}`)
    assert.ok(rootScripts[match[1]], `root script ${match[1]} exists`)
    assert.ok(match[1].startsWith('build:'), `stage script is a build:* key: ${match[1]}`)
  }
})

test('the build-stamp wrapper rides the last stage only (single closing write)', () => {
  const [packages, aggregate] = entry.stages
  assert.ok(!packages.cmd.includes('build-stamp'), 'packages stage is plain (no intermediate manifest)')
  assert.ok(rootScripts['build:stage-packages'].includes('--filter=!'), 'packages stage excludes the aggregate')
  assert.ok(aggregate.cmd.includes('build:stage-aggregate'), 'aggregate stage runs through its script')
  assert.ok(rootScripts['build:stage-aggregate'].includes('build-stamp.mjs'), 'aggregate script owns the stamp cycle')
  assert.ok(rootScripts['build:stage-aggregate'].includes('--filter=@'), 'aggregate script selects the aggregate')
})
