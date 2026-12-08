/**
 * Platform host contract (2026-12-08 migration tripwire) — the sibling of
 * `cdp-profile-contract.spec.ts` for the OTHER path this kit hardcodes.
 *
 * The platform moved `platform.xiaomimimo.com` → `mimo.mi.com` that day: the
 * old host became a pure 302 redirector, the console landed at
 * `/platform/`, and the SSO cookie generation renamed with it. Capture
 * filters the live browser's cookies by `PLATFORM_HOST`, so a stale host
 * constant fails as "debug window has no platform cookie" (HTTP 502) while
 * the window sits logged in — invisible to every other test here, because
 * they inject their own fetch and never touch the real domain. These
 * assertions pin the three values that must move together.
 * @module dsh-mimo-relogin/platform-host-contract
 */
import { describe, expect, it } from 'vitest'
import { domainMatch } from '../src/host/probe.ts'
import { PLATFORM_HOST, PLATFORM_SERVICE_TOKEN } from '../src/host/cdp.ts'
import { resolveConfig } from '../src/index.ts'

describe('platform host contract (post-migration, 2026-12-08)', () => {
  it('points the capture filter at the live platform host', () => {
    expect(PLATFORM_HOST).toBe('mimo.mi.com')
    expect(PLATFORM_SERVICE_TOKEN).toBe('mimo-mi-st_serviceToken')
  })

  it('resolves the default platformUrl onto that same host', () => {
    // The origin feeds genLoginUrl + the balance probe; the path feeds the
    // login window. Both must stay on the host the cookies are scoped to.
    const { platformUrl } = resolveConfig()
    expect(platformUrl).toBe('https://mimo.mi.com/platform/')
    expect(new URL(platformUrl).hostname).toBe(PLATFORM_HOST)
  })

  it('matches the cookie domains the live browser actually carries', () => {
    // What Storage.getCookies returned on migration day: .mimo.mi.com holds
    // the serviceToken generation, .mi.com holds userId; the retired host
    // carries nothing and must not be what the filter asks for.
    expect(domainMatch('.mimo.mi.com', PLATFORM_HOST)).toBe(true)
    expect(domainMatch('.mi.com', PLATFORM_HOST)).toBe(true)
    expect(domainMatch('.platform.xiaomimimo.com', PLATFORM_HOST)).toBe(false)
  })
})
