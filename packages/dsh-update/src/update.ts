/**
 * Family self-update support (dsh-update) — host half. Detects the installed
 * aggregate package (@linxin666/dsh-web-all), or the directly installed family
 * packages when the aggregate is absent, probes npm for newer releases, and
 * runs `pnpm update --latest` inside the owning dsh profile.
 *
 * Split out of dsh-remote-web-ui: the update surface is its own plugin row, so
 * disabling remote access never takes the update trigger away.
 *
 * Pure logic with injected seams (manifest reading, registry fetches, process
 * spawning) so the whole surface is unit-testable without touching disk,
 * network, or a real profile.
 */

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { spawn } from 'node:child_process'
import { createOutputCapture } from './console-output.ts'
import { withIdentityEncoding } from './http.ts'
import { recordKillIntent, recordKillOutcome } from './kill-audit.ts'

/** npm registry base used for version probes. */
export const NPM_REGISTRY = 'https://registry.npmjs.org'

/** The family scope every dsh-web package is published under. */
export const FAMILY_SCOPE = '@linxin666/'

/** The aggregate package that is the canonical update entry point. */
export const AGGREGATE_PACKAGE = '@linxin666/dsh-web-all'

/** Fallback anchor: this plugin's own package when the aggregate is absent. */
export const SELF_PACKAGE = '@linxin666/dsh-update'

/** GitHub repository used to surface human-readable release notes. */
export const UPDATE_RELEASE_REPO = 'zhu1090093659/dsh-web'

/** Release-notes cache freshness window (host process). */
export const RELEASE_NOTES_CACHE_TTL_MS = 10 * 60_000

/** A profile manifest `name` prefix (e.g. `dsh-profile-web`). */
const PROFILE_NAME_PREFIX = 'dsh-profile-'

/** How many ancestor directories a profile search walks before giving up. */
const PROFILE_WALK_DEPTH = 12

/** A parsed semantic version (prerelease identifiers kept as strings). */
export interface SemverParts {
  major: number
  minor: number
  patch: number
  /** Dot-split prerelease identifiers; empty when absent. */
  prerelease: string[]
}

/**
 * Parse a semantic version string (leading `v` tolerated, build metadata
 * ignored). Returns undefined for unparseable input.
 * @param value - the version string, e.g. `0.1.10` or `0.1.11-rc.1`.
 * @returns the parsed parts, or undefined.
 */
export function parseSemver(value: string): SemverParts | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(value.trim())
  if (match === null) return undefined
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] === undefined ? [] : match[4].split('.'),
  }
}

/**
 * Compare two semantic versions per the semver precedence rules (a release
 * outranks any of its prereleases; numeric prerelease identifiers compare
 * numerically and sort below alphanumeric ones). An unparseable version sorts
 * below every parseable one; two unparseable versions compare equal.
 * @param a - first version.
 * @param b - second version.
 * @returns negative when a < b, 0 when equal, positive when a > b.
 */
export function compareVersions(a: string, b: string): number {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (pa === undefined && pb === undefined) return 0
  if (pa === undefined) return -1
  if (pb === undefined) return 1
  for (const key of ['major', 'minor', 'patch'] as const) {
    if (pa[key] !== pb[key]) return pa[key] < pb[key] ? -1 : 1
  }
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0
  if (pa.prerelease.length === 0) return 1
  if (pb.prerelease.length === 0) return -1
  for (let index = 0; index < Math.max(pa.prerelease.length, pb.prerelease.length); index++) {
    const ra = pa.prerelease[index]
    const rb = pb.prerelease[index]
    if (ra === undefined) return -1
    if (rb === undefined) return 1
    if (ra === rb) continue
    const numericA = /^\d+$/.test(ra)
    const numericB = /^\d+$/.test(rb)
    if (numericA && numericB) return Number(ra) < Number(rb) ? -1 : 1
    // Numeric identifiers always sort below alphanumeric ones.
    if (numericA) return -1
    if (numericB) return 1
    return ra < rb ? -1 : 1
  }
  return 0
}

/** Read a package.json at a path, tolerating any parse/IO failure. */
function readManifest(path: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    return typeof parsed === 'object' && parsed !== null ? parsed as Record<string, unknown> : undefined
  } catch {
    return undefined
  }
}

/** The found dsh profile owning an installed package. */
export interface FoundProfile {
  /** Profile name (e.g. `web`). */
  name: string
  /** Absolute profile directory. */
  dir: string
}

/**
 * Locate the owning dsh profile by walking up from an installed package's
 * manifest until a manifest named `dsh-profile-*` appears (the profile
 * directory is the first ancestor whose package.json carries that name).
 * @param anchorManifestPath - absolute path of the anchor package.json.
 * @returns the profile name/dir, or undefined when not profile-installed.
 */
export function findProfile(anchorManifestPath: string): FoundProfile | undefined {
  let dir = dirname(anchorManifestPath)
  for (let depth = 0; depth < PROFILE_WALK_DEPTH; depth++) {
    const manifest = readManifest(join(dir, 'package.json'))
    const name = manifest?.name
    if (typeof name === 'string' && name.startsWith(PROFILE_NAME_PREFIX)) {
      return { name: name.slice(PROFILE_NAME_PREFIX.length), dir }
    }
    const parent = dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
  return undefined
}

/** A package version spec in a manifest dependencies map. */
type DependencySpec = string | { version: string } | undefined

/** Whether a dependency spec is a local link/file/dev-mode install. */
export function isLinkedSpec(spec: DependencySpec): boolean {
  if (typeof spec !== 'string') return false
  return /^(?:link|file):|^\.{1,2}(?:[/\\]|$)/.test(spec)
}

/** Whether a direct local dependency overrides one of the aggregate's children. */
function hasLinkedFamilyOverride(
  anchorManifest: Record<string, unknown>,
  profileManifest: Record<string, unknown> | undefined,
): boolean {
  const dependencies = profileManifest?.dependencies
  if (typeof dependencies !== 'object' || dependencies === null) return false
  return familyChildren(anchorManifest).some(name =>
    isLinkedSpec((dependencies as Record<string, DependencySpec>)[name]),
  )
}

/** One package's current-vs-latest comparison. */
export interface UpdatePackageStatus {
  /** Package name. */
  name: string
  /** Locally installed version. */
  current: string
  /** Latest npm release — undefined when the registry probe failed. */
  latest?: string
  /** Whether npm carries a strictly newer release. */
  outdated: boolean
  /**
   * The DSH host floor the LATEST release declares, when it declares one.
   *
   * Shown next to an available update because a floor that is not met does not
   * report an error at install time: the host's peer gate skips the whole row at
   * boot, so the plugin silently disappears and the panel is the only place
   * that could have said so beforehand (#1767).
   */
  requiresDsh?: string
}

/** Structured release-note sections shown in the update panel. */
export interface UpdateReleaseNotes {
  /** Version the notes describe. */
  version: string
  /** New feature bullets. */
  features: string[]
  /** Bug-fix bullets. */
  fixes: string[]
  /** Other-change bullets. */
  other: string[]
}

/** The full update-status snapshot served to the browser half. */
export interface UpdateStatus {
  /** npm = registry-managed (updatable); link = local dev install; missing = no anchor package. */
  mode: 'npm' | 'link' | 'missing'
  /** Owning profile name (npm mode). */
  profileName?: string
  /** The anchor package the update targets. */
  anchor?: string
  /** Per-package version comparison (anchor first). */
  packages: UpdatePackageStatus[]
  /** True when any package has a newer npm release. */
  outdated: boolean
  /** Human-readable release notes for the target release, when available. */
  notes?: UpdateReleaseNotes
  /** Whole-check failure (e.g. registry unreachable). */
  error?: string
}

/** Dependency-injection seam for checkUpdates (testable without network). */
export interface UpdateCheckDeps {
  /** Absolute path of the anchor package manifest, when resolvable. */
  anchorManifestPath?: string
  /** Resolve a package.json specifier to its absolute path (host require). */
  resolve(specifier: string): string | undefined
  /** Probe one package's latest npm version; undefined on failure. */
  fetchLatest(name: string): Promise<string | undefined>
  /**
   * Probe the DSH host floor one package's latest release declares.
   * Optional: a deployment that does not supply it simply reports no floor,
   * which is how this behaved before the field existed.
   */
  fetchLatestRequirement?(name: string): Promise<string | undefined>
  /** Fetch structured release notes for one target version, when available. */
  fetchReleaseNotes?(version: string): Promise<UpdateReleaseNotes | undefined>
}

/**
 * Resolve the anchor package's manifest path. The aggregate package is the
 * canonical entry point; this plugin's own package is the fallback. Both a
 * throwing resolve and an undefined return mean "not installed" and move on
 * to the next candidate.
 * @param resolve - a Node resolve implementation scoped to the host process.
 * @returns the absolute manifest path, or undefined when neither is installed.
 */
export function resolveAnchorManifest(
  resolve: (specifier: string) => string | undefined,
): string | undefined {
  for (const name of [AGGREGATE_PACKAGE, SELF_PACKAGE]) {
    try {
      const path = resolve(name + '/package.json')
      if (path !== undefined) return path
    } catch {
      // Not installed — try the next candidate.
    }
  }
  return undefined
}

/** The resolved update target: the profile pnpm runs in plus the package list. */
export interface UpdateTarget {
  /** Owning profile name. */
  profileName: string
  /** Absolute profile directory pnpm runs in. */
  profileDir: string
  /** The package names pnpm updates (anchor first). */
  packages: string[]
}

/**
 * Resolve what an update would touch: the owning profile directory and the
 * family package list. Fails with an error code when the anchor is missing
 * ('not-found') or is a local dev install ('link').
 * @param deps - the anchor manifest path (resolveAnchorManifest output).
 * @returns the target, or the failure code.
 */
export function resolveUpdateTarget(
  deps: { anchorManifestPath?: string },
): UpdateTarget | { error: 'not-found' | 'link' } {
  const manifestPath = deps.anchorManifestPath
  if (manifestPath === undefined) return { error: 'not-found' }
  const manifest = readManifest(manifestPath)
  if (manifest === undefined) return { error: 'not-found' }
  const anchor = typeof manifest.name === 'string' ? manifest.name : undefined
  if (anchor === undefined) return { error: 'not-found' }
  const profile = findProfile(manifestPath)
  if (profile === undefined) return { error: 'link' }
  const profileManifest = readManifest(join(profile.dir, 'package.json'))
  const spec = (profileManifest?.dependencies as Record<string, DependencySpec> | undefined)?.[anchor]
  if (isLinkedSpec(spec) || hasLinkedFamilyOverride(manifest, profileManifest)) return { error: 'link' }
  // Standalone installs carry no aggregate: the anchor's own dependency
  // list misses every sibling @linxin666/* plugin installed directly into
  // the profile, so union the profile's direct family deps (#377).
  return {
    profileName: profile.name,
    profileDir: profile.dir,
    packages: familyUpdatePackages(anchor, manifest, profileManifest),
  }
}

/** Family children of the anchor: its dependencies under the family scope. */
export function familyChildren(anchorManifest: Record<string, unknown>): string[] {
  const dependencies = anchorManifest.dependencies
  if (typeof dependencies !== 'object' || dependencies === null) return []
  const names: string[] = []
  for (const [name, spec] of Object.entries(dependencies)) {
    if (name.startsWith(FAMILY_SCOPE) && typeof spec === 'string') names.push(name)
  }
  return names
}

/** Registry-managed family packages covered by one update operation. */
function familyUpdatePackages(
  anchor: string,
  anchorManifest: Record<string, unknown>,
  profileManifest: Record<string, unknown> | undefined,
): string[] {
  const names = new Set([anchor, ...familyChildren(anchorManifest)])
  const dependencies = profileManifest?.dependencies
  if (typeof dependencies !== 'object' || dependencies === null) return [...names]
  for (const [name, spec] of Object.entries(dependencies)) {
    if (name.startsWith(FAMILY_SCOPE) && typeof spec === 'string' && !isLinkedSpec(spec)) names.add(name)
  }
  return [...names]
}

/** Concurrent registry probes in flight for one update-status call. */
export const UPDATE_PROBE_CONCURRENCY = 4

/**
 * Probe every package's latest version with a bounded number of requests in
 * flight, preserving the caller's order in the result.
 * @param names - package names to probe.
 * @param fetchLatest - the probe for one package (returns undefined on failure).
 * @returns one result per name, in the input order.
 */
export async function probeLatestVersions(
  names: readonly string[],
  fetchLatest: (name: string) => Promise<string | undefined>,
): Promise<(string | undefined)[]> {
  const results: (string | undefined)[] = new Array(names.length)
  let next = 0
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = next++
      if (index >= names.length) return
      results[index] = await fetchLatest(names[index]!)
    }
  }
  const workers = Math.min(UPDATE_PROBE_CONCURRENCY, names.length)
  await Promise.all(Array.from({ length: workers }, () => worker()))
  return results
}

/**
 * Probe the npm registry for one package's latest release.
 * @param name - the package name (scope slash URL-encoded).
 * @param fetchImpl - the fetch implementation (global fetch in the host).
 * @param timeoutMs - probe timeout.
 * @returns the latest version string, or undefined on any failure.
 */
/**
 * Probe the declared DSH host floor for each package, in the same bounded way
 * the version probe is. An absent seam answers nothing for every package, so
 * the status carries no floor rather than failing.
 * @param names - the package names to probe.
 * @param fetchLatestRequirement - the probe, when the deployment supplies one.
 * @returns one entry per name, undefined where no floor was read.
 */
export async function probeLatestRequirements(
  names: readonly string[],
  fetchLatestRequirement: ((name: string) => Promise<string | undefined>) | undefined,
): Promise<Array<string | undefined>> {
  if (fetchLatestRequirement === undefined) return names.map(() => undefined)
  return Promise.all(names.map(name => fetchLatestRequirement(name).catch(() => undefined)))
}

/**
 * Probe the DSH host floor one package's latest release declares.
 *
 * Read from the same `<registry>/<pkg>/latest` document the version probe
 * already fetches, through the SAME helper the plugin manager's compatibility
 * gate uses, so the panel and the gate can never disagree about what a release
 * requires (#1767).
 * @param name - the package name (scope slash URL-encoded).
 * @param fetchImpl - the fetch implementation (global fetch in the host).
 * @param timeoutMs - probe timeout.
 * @returns the declared floor, or undefined when none is declared or the probe failed.
 */
export async function fetchLatestDshRequirement(
  name: string,
  fetchImpl: (url: string, init?: RequestInit) => Promise<{ ok: boolean; json(): Promise<unknown> }>,
  timeoutMs = 10_000,
): Promise<string | undefined> {
  const manifest = await fetchLatestManifest(name, fetchImpl, timeoutMs)
  return manifest === undefined ? undefined : declaredDshFloor(manifest)
}

/**
 * The DSH host floor a published registry manifest declares.
 *
 * Same precedence the plugin manager compatibility gate reads: dsh.engines.dsh,
 * then engines.dsh, then peerDependencies on the host package, which is where a
 * package that declares the host only as a peer still gets its row skipped at
 * boot. A panel reading fewer of these would stay silent about a floor the gate
 * does enforce (#1767).
 *
 * This duplicates the plugin manager reader deliberately: a cross-package value
 * import is forbidden and the shared/ mirror carries fixed files, not arbitrary
 * modules. The parity test pins both readers to the same answers so they cannot
 * drift apart unnoticed.
 * @param manifest - the decoded registry version manifest.
 * @returns the declared floor, or undefined when none is declared.
 */
export function declaredDshFloor(manifest: { dsh?: unknown; engines?: unknown; peerDependencies?: unknown }): string | undefined {
  const dshEngines = (manifest.dsh as { engines?: unknown } | undefined)?.engines as { dsh?: unknown } | undefined
  const engines = (manifest.engines as { dsh?: unknown } | undefined)?.dsh
  const peers = (manifest.peerDependencies as Record<string, unknown> | undefined)?.['@deepseek-ai/dsh']
  const value = dshEngines?.dsh ?? engines ?? peers
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

export async function fetchLatestManifest(
  name: string,
  fetchImpl: (url: string, init?: RequestInit) => Promise<{ ok: boolean; json(): Promise<unknown> }>,
  timeoutMs = 10_000,
): Promise<Record<string, unknown> | undefined> {
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => { controller.abort() }, timeoutMs)
    try {
      const response = await fetchImpl(NPM_REGISTRY + '/' + name.replace('/', '%2F') + '/latest', withIdentityEncoding({ signal: controller.signal }))
      if (!response.ok) return undefined
      const body = await response.json()
      if (typeof body !== 'object' || body === null) return undefined
      return body as Record<string, unknown>
    } finally {
      clearTimeout(timer)
    }
  } catch {
    return undefined
  }
}

export async function fetchLatestVersion(
  name: string,
  fetchImpl: (url: string, init?: RequestInit) => Promise<{ ok: boolean; json(): Promise<unknown> }>,
  timeoutMs = 10_000,
): Promise<string | undefined> {
  const manifest = await fetchLatestManifest(name, fetchImpl, timeoutMs)
  const version = manifest?.version
  return typeof version === 'string' ? version : undefined
}

/** Normalize one release-note bullet. */
function cleanNoteItem(text: string): string {
  // Keep the visible label and drop Markdown link targets; issue references
  // become plain #123 because the panel has no Markdown renderer.
  return text.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/^[-*]\s+/, '').trim()
}

/** Determine the section kind for a Markdown heading line. */
function noteSectionOf(line: string): keyof Pick<UpdateReleaseNotes, 'features' | 'fixes' | 'other'> | undefined {
  const heading = /^#{1,6}\s+(.+)$/.exec(line.trim())
  if (heading === null) return undefined
  const title = heading[1].replace(/[:：].*$/, '').trim().toLowerCase()
  if (title === '新功能' || title === 'new features') return 'features'
  if (title === '修复' || title === 'bug fixes' || title === 'bugfixes') return 'fixes'
  if (title === '其他改动' || title === 'other changes') return 'other'
  return undefined
}

/**
 * Parse the GitHub Release body into the three conventional sections.
 *
 * The committed release notes are bilingual: Chinese is the default view and
 * English lives inside a `<details>` block. Prefer the Chinese sections when
 * present and fall back to the whole body for English-only releases. Bullets
 * are escaped as plain text for the panel (no Markdown renderer).
 */
function parseReleaseNotesSource(version: string, source: string): UpdateReleaseNotes | undefined {
  const notes: UpdateReleaseNotes = { version, features: [], fixes: [], other: [] }
  let current: keyof Pick<UpdateReleaseNotes, 'features' | 'fixes' | 'other'> | undefined
  for (const rawLine of source.split(/\r?\n/)) {
    const line = rawLine.trim()
    const section = noteSectionOf(line)
    if (section !== undefined) {
      current = section
      continue
    }
    if (current === undefined || !/^-\s+/.test(line)) continue
    const item = cleanNoteItem(line)
    if (item !== '') notes[current].push(item)
  }
  if (notes.features.length === 0 && notes.fixes.length === 0 && notes.other.length === 0) return undefined
  return notes
}

export function parseReleaseNotesBody(version: string, body: string): UpdateReleaseNotes | undefined {
  // The committed release notes put Chinese in the default view and English in
  // a <details> block. Parse only the default view first, then fall back to
  // the full body for English-only releases.
  return parseReleaseNotesSource(version, body.split('<details>')[0] ?? body)
    ?? parseReleaseNotesSource(version, body)
}

/**
 * Fetch and parse the GitHub Release for one `dsh-web` version.
 * @param version - the npm release version (without the `v` prefix).
 * @param fetchImpl - injected fetch; global `fetch` in the host.
 * @param timeoutMs - hard timeout for the GitHub API probe.
 * @returns structured notes, or undefined when unavailable.
 */
export async function fetchGitHubReleaseNotes(
  version: string,
  fetchImpl: (url: string, init?: RequestInit) => Promise<{ ok: boolean; json(): Promise<unknown> }> = fetch,
  timeoutMs = 10_000,
): Promise<UpdateReleaseNotes | undefined> {
  const controller = new AbortController()
  const timer = setTimeout(() => { controller.abort() }, timeoutMs)
  try {
    const response = await fetchImpl(
      `https://api.github.com/repos/${UPDATE_RELEASE_REPO}/releases/tags/v${version}`,
      withIdentityEncoding({
        headers: { accept: 'application/vnd.github+json', 'user-agent': 'dsh-web-update' },
        signal: controller.signal,
      }),
    )
    if (!response.ok) return undefined
    const body = await response.json()
    if (typeof body !== 'object' || body === null) return undefined
    const text = (body as Record<string, unknown>).body
    return typeof text === 'string' ? parseReleaseNotesBody(version, text) : undefined
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Sentinel for an installed version that could not be read (missing manifest
 * or resolve failure). It is a real-looking version so `checkUpdates` can
 * render the affected row, but the verified-update comparison must never
 * treat it as evidence — a read failure is not a version that "moved".
 */
const VERSION_UNKNOWN = '0.0.0'

/** The resolved current version of one family package (probe failure tolerated). */
function readInstalledVersion(
  resolve: (specifier: string) => string | undefined,
  name: string,
  profileDir?: string,
): string {
  try {
    const path = resolve(name + '/package.json')
    const version = path === undefined ? undefined : readManifest(path)?.version
    if (typeof version === 'string') return version
  } catch { /* fall through to the profile's direct dependency path */ }
  // Names originate in the profile dependency map, but still validate the
  // npm package shape before using one as path segments.
  if (profileDir === undefined || !/^@linxin666\/[a-z0-9][a-z0-9._-]*$/.test(name)) return VERSION_UNKNOWN
  const version = readManifest(join(profileDir, 'node_modules', ...name.split('/'), 'package.json'))?.version
  return typeof version === 'string' ? version : VERSION_UNKNOWN
}

/**
 * Build the update status: locate the anchor, detect the install mode, and
 * compare every family package against the npm registry.
 * @param deps - manifest resolution + registry probe seams.
 * @returns the status snapshot.
 */
export async function checkUpdates(deps: UpdateCheckDeps): Promise<UpdateStatus> {
  const manifestPath = deps.anchorManifestPath
  if (manifestPath === undefined) {
    return { mode: 'missing', packages: [], outdated: false }
  }
  const manifest = readManifest(manifestPath)
  if (manifest === undefined) {
    return { mode: 'missing', packages: [], outdated: false }
  }
  const anchor = typeof manifest.name === 'string' ? manifest.name : undefined
  if (anchor === undefined) {
    return { mode: 'missing', packages: [], outdated: false }
  }
  // A package inside a dsh profile directory is a registry install; one that
  // lives outside every profile (e.g. a repo checkout wired through
  // link-profile.mjs) is a local dev install pnpm cannot update.
  const profile = findProfile(manifestPath)
  const profileManifest = profile === undefined ? undefined : readManifest(join(profile.dir, "package.json"))
  const linked = profile === undefined
    || isLinkedSpec((profileManifest?.dependencies as Record<string, DependencySpec> | undefined)?.[anchor])
    || hasLinkedFamilyOverride(manifest, profileManifest)
  if (profile === undefined) {
    return { mode: 'link', packages: [], outdated: false }
  }
  // Union the profile's direct family deps so standalone installs (no
  // aggregate) still check every installed @linxin666/* plugin (#377);
  // familyUpdatePackages skips link:/file: development dependencies.
  const names = familyUpdatePackages(anchor, manifest, profileManifest)
  // The registry probes are independent, so they run concurrently — but with a
  // small ceiling rather than all at once. A full install fans out ~20 probes,
  // and on hosts behind an application-aware security middlebox that burst is
  // what gets the node process's outbound connections throttled (the update
  // check itself only ever loses latency: one probe is 10s-bounded and a
  // failure is shown as a probe failure). Four keeps the status call quick
  // while staying inside the concurrency such a middlebox tolerates (#1677).
  const latestList = await probeLatestVersions(names, deps.fetchLatest)
  // The floor rides the same registry probe the version came from, so it costs
  // no extra round trip; a deployment that wires no probe simply reports none.
  const requirements = await probeLatestRequirements(names, deps.fetchLatestRequirement)
  const packages: UpdatePackageStatus[] = []
  let probeFailures = 0
  names.forEach((name, index) => {
    const latest = latestList[index]
    if (latest === undefined) probeFailures++
    const current = readInstalledVersion(deps.resolve, name, profile.dir)
    const requiresDsh = requirements[index]
    packages.push({
      name,
      current,
      latest,
      outdated: latest !== undefined && latest !== current && compareVersions(latest, current) > 0,
      ...requiresDsh === undefined ? {} : { requiresDsh },
    })
  })
  // Registry unreachable: every probe failed — report the outage distinctly
  // instead of a misleading "all up to date" (the panel needs the reason).
  const error = probeFailures === names.length && names.length > 0 ? 'registry-unreachable' : undefined
  const targetVersion = packages.find(packageStatus => packageStatus.latest !== undefined)?.latest
  const notes = targetVersion !== undefined && deps.fetchReleaseNotes !== undefined
    ? await deps.fetchReleaseNotes(targetVersion).catch(() => undefined)
    : undefined
  return {
    mode: linked ? 'link' : 'npm',
    profileName: profile.name,
    anchor,
    packages,
    outdated: packages.some(packageStatus => packageStatus.outdated),
    ...(notes !== undefined ? { notes } : {}),
    ...(error !== undefined ? { error } : {}),
  }
}

/** Structured failure codes the browser half translates. */
export type UpdateErrorCode =
  /** pnpm is not on PATH. */
  | 'pnpm-missing'
  /** The install exceeded the hard timeout. */
  | 'timeout'
  /** The anchor package is not installed. */
  | 'not-found'
  /** The anchor is a local link/dev install pnpm cannot update. */
  | 'link'
  /** pnpm exited non-zero. */
  | 'pnpm-failed'
  /** pnpm exited 0 but the installed versions did not move. */
  | 'stale'
  /** pnpm exited 0 but the post-run version check could not verify the install. */
  | 'verify-failed'

/** Result of one update run. */
export interface UpdateRunResult {
  ok: boolean
  /** pnpm exit code (null when the process never started or was killed). */
  exitCode: number | null
  /** Captured pnpm output tail (diagnostics for the panel). */
  output: string
  /** Human-readable failure description (fallback copy). */
  error?: string
  /** Structured failure code (translated by the browser half). */
  errorCode?: UpdateErrorCode
}

/** Dependency-injection seam for runUpdate. */
export interface UpdateRunDeps {
  /** The profile directory pnpm runs in. */
  profileDir: string
  /** The package names pnpm updates. */
  packages: readonly string[]
  /** Spawn seam (defaults to child_process.spawn). */
  spawnImpl?: typeof spawn
  /** Hard timeout; the child is killed on expiry. */
  timeoutMs?: number
  /** Platform override (defaults to process.platform; test seam). */
  platform?: NodeJS.Platform
  /** Process-group kill seam (defaults to process.kill; test seam). */
  killImpl?: KillImpl
  /**
   * kill-audit.log seat for the intent-before-kill line of the timeout kill
   * (kill-preaudit-1204). Production passes `resolveKillAuditPath()`;
   * `null`/absent disables the write (tests stay write-free).
   */
  killAuditPath?: string | null
}

/** Cap on captured pnpm output (keeps error payloads bounded). */
const OUTPUT_CAP = 16 * 1024

/**
 * Characters a package name may contain before it is handed to the update
 * command line. Deliberately looser than the strict family shape (the tests
 * and future callers use short names) but it admits no whitespace, quotes,
 * shell metacharacters, or path separators beyond the scope slash.
 */
const SHELL_SAFE_PACKAGE_RE = /^@?[A-Za-z0-9][A-Za-z0-9._/-]*$/

/** Seam for the process-group kill (tests inject a recorder). */
export type KillImpl = (pid: number, signal: NodeJS.Signals) => void

/**
 * Windows cmd command-not-found stderr. With shell:true a missing shim
 * exits with code 1 or 9009 (cmd cannot report ENOENT), so the fallback chain
 * detects this message instead of the spawn error event. Supports both English
 * and localized (e.g. Chinese) cmd error messages.
 */
const WIN_CMD_MISSING_RE = /not recognized as an internal or external command|不是内部或外部命令/i

/**
 * Fold one decoded candidate output into the running total under the display
 * cap (the tail carries the failure reason).
 * @param output - the accumulated text.
 * @param text - the candidate's decoded text.
 */
function capOutput(output: string, text: string): string {
  const combined = output + text
  return combined.length > OUTPUT_CAP ? combined.slice(combined.length - OUTPUT_CAP) : combined
}

/**
 * Bypass for pnpm's supply-chain gate: `minimumReleaseAge` (default 24 h)
 * silently skips same-day releases — `pnpm update --latest` then exits 0
 * without moving anything and the post-run verification would misreport a
 * stale no-op. The update here is explicitly user-initiated and the panel
 * shows exactly which versions are being installed, so the gate only adds a
 * confusing silent no-op; override it per-invocation instead of asking every
 * user to edit the profile's pnpm-workspace.yaml.
 *
 * The key is kebab-case on purpose. pnpm 12 stops accepting camelCase after
 * `--config.` (`--config.minimumReleaseAge=0` is accepted as a flag, changes
 * nothing, and prints no warning), while pnpm 11 accepts both spellings — so
 * kebab-case is the only spelling that overrides the gate on both majors
 * (#1897). The panel then sees a green exit with nothing moved and reports
 * `stale`.
 */
const MIN_RELEASE_AGE_OVERRIDE = '--config.minimum-release-age=0'

/**
 * Run the update inside the profile directory. Tries pnpm first, falls back
 * to corepack and then npx when the previous command is missing (ENOENT);
 * all candidates share one hard timeout and keep accumulating output.
 * @param deps - profile dir, package list, and spawn/timeout seams.
 * @returns the outcome with captured output.
 */
export function runUpdate(deps: UpdateRunDeps): Promise<UpdateRunResult> {
  return new Promise((resolve) => {
    const spawnImpl = deps.spawnImpl ?? spawn
    const platform = deps.platform ?? process.platform
    // The names come from the profile/anchor manifests and the win32 candidate
    // runs through a shell, so anything outside the npm name shape is dropped
    // instead of being concatenated into a command line (a dependency key
    // containing shell metacharacters would otherwise run as a second command).
    const packages = deps.packages.filter(name => SHELL_SAFE_PACKAGE_RE.test(name))
    // Windows ships pnpm/corepack/npx as .cmd shims; Node's spawn cannot
    // start .cmd files directly (ENOENT even when installed), so route
    // them through cmd.exe there. POSIX spawns stay shell-free.
    // POSIX: the child leads its own process group (detached) so the timeout
    // can signal pnpm's whole tree — pnpm spawns lifecycle-script children that
    // a direct SIGTERM to the wrapper leaves running against the profile.
    const spawnOptions: Record<string, unknown> = {
      cwd: deps.profileDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(platform === 'win32' ? { shell: true } : { detached: true }),
    }
    const killImpl: KillImpl = deps.killImpl ?? process.kill
    // Ordered fallback chain: each is tried only when the previous one is
    // missing on PATH (ENOENT on the spawn error event, never on close).
    // `--latest` is required: dsh plugin writes exact-version specs (e.g.
    // "0.1.12" without a range), and plain `pnpm update` treats an exact spec
    // as pinned — it prints "Already up to date" and exits 0 without moving
    // the installed version, so the panel would report a false success.
    // `MIN_RELEASE_AGE_OVERRIDE` rides along every candidate: without it the
    // pnpm 11/12 minimumReleaseAge gate (default 24 h) silently keeps same-day
    // releases in place, which the post-run verification would then have to
    // surface as `stale` even though the update is legitimate.
    const candidates: ReadonlyArray<{ command: string; args: string[] }> = [
      { command: 'pnpm', args: ['update', '--latest', MIN_RELEASE_AGE_OVERRIDE, ...packages] },
      { command: 'corepack', args: ['pnpm', 'update', '--latest', MIN_RELEASE_AGE_OVERRIDE, ...packages] },
      { command: 'npx', args: ['--yes', 'pnpm', 'update', '--latest', MIN_RELEASE_AGE_OVERRIDE, ...packages] },
    ]
    // `output` accumulates across candidates for UI display; `currentOutput`
    // is reset per candidate and carries only that candidate's own diagnostics
    // (its tail is subject to OUTPUT_CAP). The win32 missing-command test must
    // run against `currentOutput` so a previous candidate's 'not recognized'
    // stderr cannot misclassify a real failure in the next one.
    // Each candidate accumulates raw bytes and is decoded exactly once
    // (console-output.ts): decoding per `data` event splits a multi-byte
    // character that straddles two reads into replacement characters, which is
    // what the panel then shows as garbled pnpm diagnostics.
    let output = ''
    let capture = createOutputCapture(OUTPUT_CAP)
    let candidateFolded = false
    const append = (chunk: Buffer): void => { capture.push(chunk) }
    /** This candidate's decoded text (idempotent). */
    const candidateText = (): string => capture.read()
    /** Fold this candidate's text into the running output exactly once. */
    const foldCandidate = (): void => {
      if (candidateFolded) return
      candidateFolded = true
      output = capOutput(output, capture.read())
    }
    let currentChild: ReturnType<typeof spawnImpl> | undefined
    /** Command line of the running candidate (the intent row's `cmd` face). */
    let currentCommand = ''
    // Terminal guard: once a result is produced the promise is settled and no
    // further candidate is started (a killed child's late close must not
    // respawn anything after a timeout resolution).
    let finished = false
    const finish = (result: UpdateRunResult): void => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      resolve(result)
    }
    const timer = setTimeout(() => {
      if (finished) return
      const pid = (currentChild as { pid?: number } | undefined)?.pid
      // intent-before-kill（kill-preaudit-1204）：超时杀动手前先落 outcome=pending
      // 意图行（actor=dsh-update，单账本 ~/.dsh/kill-audit.log）；recordKillIntent
      // fail-open —— 写账失败/未接座位绝不挡杀。outcome 由 killer/child 的 close
      // 观测补行（观测不到 = 留 pending，不伪造结果）。
      const intent = pid !== undefined && pid > 0
        ? {
            path: deps.killAuditPath,
            actor: 'dsh-update',
            pid,
            cmd: currentCommand,
            reason: 'update:timeout',
          }
        : null
      if (intent !== null) recordKillIntent(intent)
      if (platform === 'win32') {
        // cmd.exe under shell:true only kills the shell wrapper; kill the whole
        // process tree best-effort so pnpm/npx do not keep running.
        if (intent !== null) {
          try {
            // A spawn failure arrives as an asynchronous 'error' event, which
            // the try/catch cannot see; an emitter with no error listener throws
            // and would take the host process down on this path.
            const killer = spawnImpl('taskkill', ['/pid', String(pid), '/t', '/f'], { stdio: 'ignore' })
            let outcomeSettled = false
            const settle = (outcome: 'killed' | 'kill-failed', detail: string): void => {
              if (outcomeSettled) return
              outcomeSettled = true
              recordKillOutcome({ ...intent, outcome, detail })
            }
            killer.on?.('close', (code: number | null) =>
              settle(code === 0 ? 'killed' : 'kill-failed', `taskkill rc=${String(code)}`))
            killer.on?.('error', (error: Error) =>
              settle('kill-failed', `taskkill error=${error.message}`))
          } catch {
            // Best-effort kill; fall through to the timeout result.
          }
        }
      } else {
        // Detached child: its process-group id is its pid, so the negative pid
        // reaches pnpm's grandchildren too. A group kill throws when the child
        // already exited; fall back to the direct kill.
        if (pid !== undefined && pid > 0) {
          // intent 行已在上方落（两分支共用一行）；SIGTERM 落地 = 子进程退出，
          // close 观测补 outcome（already-gone 形留 pending，不伪造）。
          currentChild?.once?.('close', (code: number | null) => {
            if (intent !== null) {
              recordKillOutcome({ ...intent, outcome: 'killed', detail: `SIGTERM; child closed code=${String(code)}` })
            }
          })
          try {
            killImpl(-pid, 'SIGTERM')
          } catch {
            try { currentChild?.kill('SIGTERM') } catch { /* already gone */ }
          }
        } else {
          currentChild?.kill('SIGTERM')
        }
      }
      foldCandidate()
      finish({ ok: false, exitCode: null, output, error: 'update timed out; install process killed', errorCode: 'timeout' })
    }, deps.timeoutMs ?? 10 * 60_000)
    const runCandidate = (index: number): void => {
      if (finished) return
      if (index >= candidates.length) {
        finish({
          ok: false,
          exitCode: null,
          output,
          error: 'pnpm not found on PATH (tried pnpm, corepack, npx); install pnpm and restart the app',
          errorCode: 'pnpm-missing',
        })
        return
      }
      const candidate = candidates[index]
      currentCommand = [candidate.command, ...candidate.args].join(' ')
      capture = createOutputCapture(OUTPUT_CAP)
      candidateFolded = false
      const child = spawnImpl(candidate.command, candidate.args, spawnOptions)
      currentChild = child
      let settled = false
      const once = (fn: () => void): void => {
        if (settled) return
        settled = true
        fn()
      }
      child.stdout?.on('data', append)
      child.stderr?.on('data', append)
      child.on('error', (error: Error) => {
        once(() => {
          foldCandidate()
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            // Command missing: try the next candidate in the chain.
            runCandidate(index + 1)
          } else {
            finish({ ok: false, exitCode: null, output, error: error.message, errorCode: undefined })
          }
        })
      })
      child.on('close', (code: number | null) => {
        if (settled || finished) return
        // Windows + shell: a missing command reports exit 1 or 9009 with
        // 'not recognized' or localized message instead of ENOENT — keep the
        // chain going. Checked against this candidate's own output so a prior
        // fallback's stderr cannot misclassify a real failure here.
        if (platform === 'win32' && (code === 9009 || (code !== 0 && WIN_CMD_MISSING_RE.test(candidateText())))) {
          foldCandidate()
          runCandidate(index + 1)
          return
        }
        settled = true
        foldCandidate()
        finish({
          ok: code === 0,
          exitCode: code,
          output,
          error: code === 0 ? undefined : `${candidate.command} exited with code ` + String(code),
          ...(code === 0 ? {} : { errorCode: 'pnpm-failed' as const }),
        })
      })
    }
    runCandidate(0)
  })
}

/** Seam set for the verified update run (run + post-run status check). */
export interface UpdateRunVerifiedDeps {
  /** The pnpm run (profile dir + package list). */
  run: UpdateRunDeps
  /** The post-run status check (same seams as checkUpdates). */
  check: UpdateCheckDeps
}

/**
 * Run the update, then verify the installed versions actually moved. pnpm
 * exits 0 even when it silently kept the installed versions — runUpdate
 * overrides the pnpm 11/12 `minimumReleaseAge` gate (default 24 h) with
 * `--config.minimum-release-age=0`, but a pnpm that ignores the override or
 * another silent no-op can still keep versions in place — so a green exit
 * alone must not report a misleading "update complete". Re-read the
 * installed versions afterwards and surface a `stale` failure (with the
 * captured pnpm output) when nothing moved, so the panel can tell the user
 * how to unblock the gate instead of claiming success.
 *
 * The stale decision anchors on the pre-run installed versions, not on the
 * registry latest: under a lenient gate pnpm may move 0.1.12 -> 0.1.13 while
 * latest stays 0.1.15 — that is a real update, not stale. The post-run anchor
 * path is re-resolved rather than reused from boot time: pnpm removes the old
 * version's .pnpm directory on update, so a boot-time captured path would
 * fail to read and collapse a successful update into a bogus 'missing'.
 *
 * A green exit whose verification has nothing to compare (registry probe
 * outage, missing anchor, non-npm mode) is reported as `verify-failed` — it
 * must never read as success. A green exit where no package moved but the
 * post-run check could not prove the install is fully current (a partial
 * probe failure hides whether a gate kept something back) is also
 * `verify-failed`: it must not collapse into a success either.
 * @param deps - the run and check seams.
 * @returns the run result; `stale` when exit 0 left every version in place,
 * `verify-failed` when the post-run check could not verify anything.
 */
export async function runUpdateVerified(deps: UpdateRunVerifiedDeps): Promise<UpdateRunResult> {
  // Pre-run snapshot: the installed versions the update starts from. Only
  // successfully-read versions are recorded — a read failure (VERSION_UNKNOWN)
  // is not a baseline and must not look like a version that "moved", or a
  // green exit that left everything in place could be mistaken for success.
  const before = new Map<string, string>()
  for (const name of deps.run.packages) {
    const version = readInstalledVersion(deps.check.resolve, name, deps.run.profileDir)
    if (version !== VERSION_UNKNOWN) before.set(name, version)
  }
  const result = await runUpdate(deps.run)
  if (!result.ok) return result
  // Re-resolve the anchor after the run: pnpm removes the old version's
  // .pnpm directory, so a boot-time captured path no longer reads. Fall back
  // to the provided path only when nothing resolves now.
  const anchorManifestPath = resolveAnchorManifest(deps.check.resolve) ?? deps.check.anchorManifestPath
  const status = await checkUpdates({ ...deps.check, anchorManifestPath })
  // A green exit with no comparable result is not a success: registry probe
  // outage, missing anchor, or a non-npm install mode all mean the post-run
  // check could not verify anything.
  if (status.error !== undefined || status.mode !== 'npm') {
    return {
      ...result,
      ok: false,
      errorCode: 'verify-failed',
      error: 'pnpm exited 0 but the post-run version check could not verify the install',
    }
  }
  // A package "moved" only when a known pre-run version differs from a known
  // post-run version. A read failure on either side (VERSION_UNKNOWN) is not
  // evidence of movement and must not turn a no-op update into a success; a
  // package without a pre-run baseline is ignored — only the packages pnpm
  // was told to update count as evidence.
  const moved = status.packages.some(packageStatus => {
    const beforeVersion = before.get(packageStatus.name)
    if (beforeVersion === undefined || packageStatus.current === VERSION_UNKNOWN) return false
    return packageStatus.current !== beforeVersion
  })
  if (moved) return result
  // Nothing moved. A green exit is only a true no-op when the post-run check
  // proves the install is already current: every probe succeeded and nothing
  // is outdated. If a probe failed we cannot tell "already up to date" from
  // "a gate silently kept it back", so report verify-failed rather than a
  // false success.
  if (status.outdated) {
    // stale: the check ran, a newer release exists, and no package moved
    // (e.g. the pnpm 11/12 minimumReleaseAge gate kept everything in place).
    return {
      ...result,
      ok: false,
      errorCode: 'stale',
      error: 'pnpm exited 0 but the installed versions did not change',
    }
  }
  const unverifiable = status.packages.some(packageStatus => packageStatus.latest === undefined)
  if (unverifiable) {
    return {
      ...result,
      ok: false,
      errorCode: 'verify-failed',
      error: 'pnpm exited 0 but the post-run version check could not verify the install',
    }
  }
  return result
}
