/**
 * CDP profile resolution tripwire — the dsh-web half of the machine gate that
 * pins every consumer on this machine to the ONE resolution contract
 * (explicit config > $CHROME_PROFILE > `~/.cdp`), the same three-state shape
 * Go asserts at m-note `content/tech/career/job-market/internal/cdp/cdp_integration_test.go:233`.
 *
 * Why this exists (2026-11-29): the kit once hardcoded
 * `D:\tech\m-note\.local\chrome-profile`; the 2026-11-22 profile eviction
 * (cdp-profile-evict-1122) moved the profile to `~/.cdp` and this package was
 * missed — a cold start on 2026-11-28 23:41 silently rebuilt a 37 MB empty
 * profile at the old path and the mimo login state vanished with it. The fix
 * lives in `resolveChromeProfile`; this file is the gate that stops the next
 * path migration from being missed again (AGENTS #14: no bare-memory rules).
 *
 * Second leg: `src/` must never carry the evicted path literal in live code
 * again. The one permitted shape is a comment line — the historical note at
 * `src/index.ts:33` documents the incident itself (the reason this tripwire
 * exists), so comments are exempt by design; any hit outside a comment fails.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import os from 'node:os'
import { resolveChromeProfile, resolveConfig } from '../src/index.ts'

const ENV_KEY = 'CHROME_PROFILE'
const PKG_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const SRC_DIR = path.join(PKG_ROOT, 'src')
/** Same shape as the acceptance gate `rg 'local.chrome-profile' src`. */
const EVICTED_LITERAL = /local.chrome-profile/

let savedEnv: string | undefined

beforeEach(() => {
  savedEnv = process.env[ENV_KEY]
  delete process.env[ENV_KEY]
})

afterEach(() => {
  if (savedEnv === undefined) delete process.env[ENV_KEY]
  else process.env[ENV_KEY] = savedEnv
})

describe('resolveChromeProfile contract (three states, Go cdp_integration_test.go:233 sibling)', () => {
  it('operator lands on homedir/.cdp when neither config nor CHROME_PROFILE is set', () => {
    // Given CHROME_PROFILE is absent from the environment
    // When resolveConfig() runs with no arguments
    // Then the profile is homedir/.cdp — the contract's third state
    const resolved = resolveConfig()
    expect(resolved.profile.endsWith('.cdp')).toBe(true)
    expect(resolved.profile).toBe(path.join(os.homedir(), '.cdp'))
    expect(resolveChromeProfile()).toBe(path.join(os.homedir(), '.cdp'))
  })

  it('operator lands on the CHROME_PROFILE value while explicit config stays absent', () => {
    // Given CHROME_PROFILE points at a directory of the operator's choosing
    // When the config resolves without an explicit chromeProfile
    // Then the env value wins — the contract's second state
    process.env[ENV_KEY] = 'D:/profiles/from-env'
    expect(resolveConfig().profile).toBe('D:/profiles/from-env')
    expect(resolveChromeProfile()).toBe('D:/profiles/from-env')
  })

  it('operator lands on the explicit chromeProfile even while CHROME_PROFILE is set', () => {
    // Given CHROME_PROFILE points elsewhere and the caller passes chromeProfile
    // When the config resolves
    // Then the explicit value wins — the contract's highest state
    process.env[ENV_KEY] = 'D:/profiles/from-env'
    expect(resolveConfig({ chromeProfile: 'D:/profiles/explicit' }).profile).toBe('D:/profiles/explicit')
    expect(resolveChromeProfile('D:/profiles/explicit')).toBe('D:/profiles/explicit')
  })
})

describe('src/ evicted-path literal gate', () => {
  it('operator ships no live src line carrying the evicted m-note path (comments exempt)', () => {
    // Given every source file under src/
    // When each line is scanned for the evicted `local.chrome-profile` literal
    // Then only comment lines may hit — live code hits fail the gate
    const files = readdirSync(SRC_DIR, { recursive: true, encoding: 'utf8' }) as string[]
    const hits: Array<{ file: string; line: number; text: string; comment: boolean }> = []
    for (const relative of files) {
      if (!relative.endsWith('.ts')) continue
      const full = path.join(SRC_DIR, relative)
      const lines = readFileSync(full, 'utf8').split(/\r?\n/)
      lines.forEach((text, index) => {
        if (!EVICTED_LITERAL.test(text)) return
        const trimmed = text.trim()
        const comment = trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*')
        hits.push({ file: relative, line: index + 1, text: trimmed, comment })
      })
    }
    const liveCodeHits = hits.filter((hit) => !hit.comment)
    expect(liveCodeHits, `evicted path literal in live src code: ${JSON.stringify(liveCodeHits, null, 2)}`).toEqual([])
    // Current shape is the single historical note; if it ever disappears the gate stays green (0 hits is fine).
    for (const hit of hits) expect(hit.comment, `${hit.file}:${hit.line} must be a comment line`).toBe(true)
  })
})
