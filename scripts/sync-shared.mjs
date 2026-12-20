#!/usr/bin/env node
'use strict'

/**
 * sync-shared — mirror shared/client/settings and shared/host (the
 * family-shared modules) into the consuming plugin packages.
 *
 * The trio lives exactly once under shared/client/settings and is copied,
 * with a generated-file header, to each consumer's src/client/. The copies
 * are committed (same policy as the dsh-skins built assets) so packages stay
 * self-contained for typecheck, test, and publish. The --check mode fails on
 * any drift and runs in CI through test:scripts.
 *
 * Usage:
 *   node scripts/sync-shared.mjs             # rewrite every consumer copy
 *   node scripts/sync-shared.mjs --check     # fail when any copy drifts or any
 *                                            # orphan header shows up
 *
 * --check validates two things: every manifest target matches its source, and
 * no file outside the manifest carries the generated header. The second check
 * exists because a copy the manifest never names drifts in silence: that is
 * exactly how packages/dsh-task-fsm/src/host/http.ts went stale until
 * session-charset-guard-1127's typecheck exploded in an unrelated package.
 * SYNC_SHARED_ROOT points both checks at a fixture tree; the tests use it to
 * exercise the exit code hermetically.
 */

import { mkdir, open, readdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
export const REPO_ROOT = resolve(SCRIPT_DIR, '..')
/**
 * The sync manifest: every shared-module copy this repo carries. Sources
 * live exactly once under shared/; consumers import the committed copy.
 */
// Consumers of the settings card trio: one list, three derivations below.
// dsh-web-settings consumes the trio too: the family-wide telemetry switch is a
// page-level setting, so it renders through the same card chrome (a static
// header plus a trailing switch) instead of a section of its own.
const SETTINGS_CONSUMERS = ['dsh-web-settings', 'dsh-task-board', 'dsh-task-board-github', 'dsh-remote-web-ui', 'dsh-market', 'dsh-liangshen', 'dsh-agents', 'dsh-usage']
const SETTINGS_CARD_CONSUMERS = [...SETTINGS_CONSUMERS]
// Consumers of the entry-bound form fallback: every package whose card binds a
// family settings namespace through the shared forms service. It is a superset
// of the card trio — dsh-session-archive carries its own card but binds the
// same way.
// dsh-web-settings is deliberately absent: it renders the card chrome around a
// local browser preference and binds no Host namespace, so it needs no entry-
// bound form transport.
const SETTINGS_ENTRY_FORM_CONSUMERS = [
  ...SETTINGS_CONSUMERS.filter(pkg => pkg !== 'dsh-web-settings'),
  'dsh-session-archive',
]

const MANIFEST = [
  {
    file: 'settings-form.ts',
    source: 'shared/client/settings/settings-form.ts',
    targets: SETTINGS_CONSUMERS.map(pkg => `packages/${pkg}/src/client/settings-form.ts`),
  },
  {
    file: 'PluginSettingsCard.tsx',
    source: 'shared/client/settings/PluginSettingsCard.tsx',
    targets: SETTINGS_CONSUMERS.map(pkg => `packages/${pkg}/src/client/PluginSettingsCard.tsx`),
  },
  {
    file: 'settings-card.module.css',
    source: 'shared/client/settings/settings-card.module.css',
    targets: SETTINGS_CARD_CONSUMERS.map(pkg => `packages/${pkg}/src/client/settings-card.module.css`),
  },
  {
    // The segmented control with the sliding highlight: the card fields'
    // small choices render through it, and so does the Web Extensions TAB
    // strip in dsh-web-settings.
    file: 'SegmentGroup.tsx',
    source: 'shared/client/settings/SegmentGroup.tsx',
    targets: SETTINGS_CARD_CONSUMERS.map(pkg => `packages/${pkg}/src/client/SegmentGroup.tsx`),
  },
  {
    // The coarse slider bubble a bounded numeric field offers on hover.
    file: 'RangeBubble.tsx',
    source: 'shared/client/settings/RangeBubble.tsx',
    targets: SETTINGS_CARD_CONSUMERS.map(pkg => `packages/${pkg}/src/client/RangeBubble.tsx`),
  },
  {
    // One settings page's seat in either the Web Extensions parent or the
    // legacy first-level settings navigation. The service owns keyed mounting;
    // this helper only reconciles the standalone fallback.
    file: 'web-extension-page.ts',
    source: 'shared/client/settings/web-extension-page.ts',
    targets: [
      'packages/dsh-market/src/client/web-extension-page.ts',
      'packages/dsh-usage/src/client/web-extension-page.ts',
    ],
  },
  {
    // Family plugin-card seat: one card component, dispatched into whichever
    // plugin-card seat the running host declares (the family group's list seat
    // or the official keyed one), with the refusal logged rather than swallowed
    // (issue #1589).
    file: 'plugin-card-seat.ts',
    source: 'shared/client/settings/plugin-card-seat.ts',
    targets: [
      'packages/dsh-remote-web-ui/src/client/plugin-card-seat.ts',
      'packages/dsh-task-board/src/client/plugin-card-seat.ts',
      'packages/dsh-liangshen/src/client/plugin-card-seat.ts',
      'packages/dsh-agents/src/client/plugin-card-seat.ts',
    ],
  },
  {
    // Fallback settings transport for a page that serves no family binder: the
    // form is bound to the profile entry id the Host actually serves, and
    // rebound when the shared describe mirror answers with a different one of
    // this package's rows. A one-shot guess left the card on an entry the Host
    // does not serve, so every save was rejected (issue: the LiangShen card
    // reported "the deployment did not accept these values" for every edit).
    file: 'settings-entry-form.ts',
    source: 'shared/client/settings/settings-entry-form.ts',
    targets: SETTINGS_ENTRY_FORM_CONSUMERS.map(pkg => `packages/${pkg}/src/client/settings-entry-form.ts`),
  },
  {
    file: 'dsh-home.ts',
    source: 'shared/host/dsh-home.ts',
    targets: [
      'packages/dsh-liangshen/src/dsh-home.ts',
      'packages/dsh-task-board/src/dsh-home.ts',
      'packages/dsh-plugin-manager/src/host/dsh-home.ts',
      'packages/dsh-remote-web-ui/src/dsh-home.ts',
      'packages/dsh-ssh/src/dsh-home.ts',
      'packages/dsh-web-settings/src/dsh-home.ts',
      'packages/dsh-market/src/dsh-home.ts',
      'packages/dsh-git-graph/src/host/dsh-home.ts',
      'packages/dsh-usage/src/dsh-home.ts',
      'packages/dsh-session-archive/src/dsh-home.ts',
      'packages/dsh-session-dispatch/src/dsh-home.ts',
      'packages/dsh-auto-route/src/dsh-home.ts',
      'packages/dsh-session-revive/src/dsh-home.ts',
      'packages/dsh-remote-bridge/src/host/dsh-home.ts',
      // task-fsm's copy was never listed, so nothing ever fanned out to it
      // (orphan found by the sync-shared-orphan-probe-1128 sweep).
      'packages/dsh-task-fsm/src/dsh-home.ts',
      // L8b (fsm-retire-closeout-1219): the freeze plugin mounts its own host
      // entry, so it carries its own resolveDshHome copy (批4 摘 task-fsm 后
      // freeze 成为本条的最后在册目标之一).
      'packages/dsh-session-freeze/src/dsh-home.ts',
    ],
  },
  {
    // kill-audit.log intent face (kill-preaudit-1204): the host-side actors
    // that append pending/killed pairs to the single python-authored account.
    file: 'kill-audit.ts',
    source: 'shared/host/kill-audit.ts',
    targets: [
      // freeze-out-fsm-1216 Phase B: the kill-audit face moved with the
      // reclaim-kill leg into the freeze package (dsh-task-fsm copy retired).
      'packages/dsh-session-freeze/src/host/kill-audit.ts',
      'packages/dsh-update/src/kill-audit.ts',
    ],
  },
  {
    // Tool-surface conventions: the prompt-section order band, the
    // visibility-gated guidance provider, and the per-agent scoped install
    // lifecycle shared by every package that registers model-facing tools.
    file: 'tool-surface.ts',
    source: 'shared/host/tool-surface.ts',
    targets: [
      'packages/dsh-ssh/src/tool-surface.ts',
      'packages/dsh-task-board/src/tool-surface.ts',
      'packages/dsh-task-board-github/src/tool-surface.ts',
      'packages/dsh-agents/src/tool-surface.ts',
    ],
  },
  {
    file: 'mount-once.ts',
    source: 'shared/host/mount-once.ts',
    targets: [
      'packages/dsh-ssh/src/mount-once.ts',
      'packages/dsh-remote-web-ui/src/mount-once.ts',
      'packages/dsh-remote-bridge/src/mount-once.ts',
      'packages/dsh-liangshen/src/mount-once.ts',
      'packages/dsh-task-board/src/mount-once.ts',
      'packages/dsh-task-board-github/src/mount-once.ts',
      'packages/dsh-git-graph/src/mount-once.ts',
      'packages/dsh-plugin-manager/src/mount-once.ts',
      'packages/dsh-web-settings/src/mount-once.ts',
      'packages/dsh-skill-explorer/src/mount-once.ts',
      'packages/dsh-market/src/mount-once.ts',
      'packages/dsh-usage/src/mount-once.ts',
      'packages/dsh-session-archive/src/mount-once.ts',
      'packages/dsh-session-dispatch/src/mount-once.ts',
      'packages/dsh-sysmon/src/mount-once.ts',
      'packages/dsh-auto-route/src/mount-once.ts',
      'packages/dsh-session-revive/src/mount-once.ts',
      // Never listed until the sync-shared-orphan-probe-1128 sweep: task-fsm's
      // generated copy sat outside the fan-out.
      'packages/dsh-task-fsm/src/mount-once.ts',
      'packages/dsh-mimo-relogin/src/mount-once.ts',
      'packages/dsh-update/src/mount-once.ts',
      // L8b (fsm-retire-closeout-1219): the freeze plugin's own entry guards
      // with the same mount-once copy (批4 摘 task-fsm 后 freeze 留守).
      'packages/dsh-session-freeze/src/mount-once.ts',
    ],
  },

  {
    file: 'telemetry.ts',
    source: 'shared/client/telemetry.ts',
    targets: [
      'packages/dsh-market/src/client/telemetry.ts',
      'packages/dsh-message-edit/src/client/telemetry.ts',
      'packages/dsh-git-graph/src/client/telemetry.ts',
      'packages/dsh-plugin-manager/src/client/telemetry.ts',
      'packages/dsh-remote-web-ui/src/client/telemetry.ts',
      'packages/dsh-session-id/src/client/telemetry.ts',
      'packages/dsh-skill-explorer/src/client/telemetry.ts',
      'packages/dsh-ssh/src/client/telemetry.ts',
      'packages/dsh-task-board/src/client/telemetry.ts',
      'packages/dsh-web-settings/src/client/telemetry.ts',
      'packages/dsh-update/src/client/telemetry.ts',
    ],
  },
  {
    // Main-view Session derivation: the Client Session Controller dropped its
    // global `current` selection at 0.1.6-alpha.2 in favour of per-source
    // ownership counts, so every plugin that needs "the session the main view
    // shows" shares this one derivation instead of guessing at a replacement.
    file: 'main-session.ts',
    source: 'shared/client/main-session.ts',
    targets: [
      'packages/dsh-task-board/src/client/main-session.ts',
      'packages/dsh-session-id/src/client/main-session.ts',
      'packages/dsh-liangshen/src/client/main-session.ts',
      'packages/dsh-git-graph/src/client/main-session.ts',
      'packages/dsh-session-archive/src/client/main-session.ts',
    ],
  },
  {
    file: 'pair-access.ts',
    source: 'shared/host/pair-access.ts',
    // One targets list: this entry once carried two `targets:` keys and an
    // object literal keeps only the later one, so the dsh-sysmon copy named on
    // the first line was never fanned out (orphan, sync-shared-orphan-probe-1128).
    // The dsh-pet row from that first line is dropped: pet ships as a satellite
    // and packages/dsh-pet does not exist in this repo.
    targets: [
      'packages/dsh-git-graph/src/host/pair-access.ts',
      'packages/dsh-skill-explorer/src/pair-access.ts',
      'packages/dsh-sysmon/src/host/pair-access.ts',
      'packages/dsh-usage/src/host/pair-access.ts',
    ],
  },
  {
    file: 'loopback.ts',
    source: 'shared/host/loopback.ts',
    // One targets list: two `targets:` keys once sat here, the object literal
    // kept only the later one, and every copy named only on the first line
    // (dsh-session-dispatch, dsh-auto-route, dsh-session-revive, dsh-mimo-relogin,
    // dsh-sysmon) was an orphan nobody fanned out (sync-shared-orphan-probe-1128).
    // The dsh-pet / dsh-tool-describe-image / dsh-doctor rows from that first
    // line are dropped: those packages are absent here (pet ships as a satellite).
    targets: [
      'packages/dsh-ssh/src/loopback.ts',
      'packages/dsh-git-graph/src/host/loopback.ts',
      'packages/dsh-remote-web-ui/src/loopback.ts',
      'packages/dsh-task-board/src/loopback.ts',
      'packages/dsh-task-board-github/src/loopback.ts',
      'packages/dsh-skill-explorer/src/loopback.ts',
      'packages/dsh-plugin-manager/src/host/loopback.ts',
      'packages/dsh-market/src/loopback.ts',
      'packages/dsh-usage/src/host/loopback.ts',
      'packages/dsh-session-archive/src/host/loopback.ts',
      'packages/dsh-session-dispatch/src/host/loopback.ts',
      'packages/dsh-auto-route/src/host/loopback.ts',
      'packages/dsh-session-revive/src/host/loopback.ts',
      'packages/dsh-mimo-relogin/src/host/loopback.ts',
      'packages/dsh-sysmon/src/host/loopback.ts',
      // task-fsm's copy was never listed on either line (same gap as its
      // dsh-home.ts / mount-once.ts rows above).
      'packages/dsh-task-fsm/src/host/loopback.ts',
      'packages/dsh-update/src/loopback.ts',
      'packages/dsh-browser-view/src/host/loopback.ts',
      // L8b (fsm-retire-closeout-1219): the freeze plugin's own routes fence
      // loopback themselves once it stops riding fsm's deps bag.
      'packages/dsh-session-freeze/src/host/loopback.ts',
    ],
  },
  {
    file: 'http.ts',
    source: 'shared/host/http.ts',
    targets: [
      'packages/dsh-market/src/http.ts',
      'packages/dsh-skill-explorer/src/http.ts',
      'packages/dsh-web-settings/src/http.ts',
      'packages/dsh-git-graph/src/host/http.ts',
      'packages/dsh-ssh/src/http.ts',
      'packages/dsh-plugin-manager/src/host/http.ts',
      'packages/dsh-remote-web-ui/src/http.ts',
      'packages/dsh-task-board/src/http.ts',
      'packages/dsh-task-board-github/src/host/http.ts',
      // task-fsm keeps a generated copy too (its routes readBoundedJson); it was
      // missing from this list, so its copy silently went stale until a typecheck
      // caught the drift (session-charset-guard-1127).
      'packages/dsh-task-fsm/src/host/http.ts',
      'packages/dsh-usage/src/host/http.ts',
      'packages/dsh-session-archive/src/host/http.ts',
      'packages/dsh-session-dispatch/src/host/http.ts',
      'packages/dsh-sysmon/src/host/http.ts',
      'packages/dsh-auto-route/src/host/http.ts',
      'packages/dsh-session-revive/src/host/http.ts',
      'packages/dsh-mimo-relogin/src/host/http.ts',
      'packages/dsh-update/src/http.ts',
      // L8b (fsm-retire-closeout-1219): freeze's own routes read the bounded
      // body reader / JSON writer from this copy (deps-bag retirement).
      'packages/dsh-session-freeze/src/host/http.ts',
    ],
  },
  {
    // The shared setup carries the browser-module loader and the storage
    // repair Node 25 needs (see its header); a consumer of the shared vitest
    // config runs this copy through setupFiles.
    file: 'vitest.setup.ts',
    source: 'shared/vitest.setup.ts',
    targets: [
      'packages/dsh-web-settings/vitest.setup.ts',
      'packages/dsh-remote-web-ui/vitest.setup.ts',
      'packages/dsh-git-graph/vitest.setup.ts',
      'packages/dsh-task-board/vitest.setup.ts',
      'packages/dsh-task-board-github/vitest.setup.ts',
      'packages/dsh-update/vitest.setup.ts',
    ],
  },
  {
    // Page-wide body mutation hub: exactly one document.body childList
    // observer shared by every family consumer (sidebar entries, center
    // panels, the aggregate shell shims), instead of one per plugin.
    file: 'body-mutations.ts',
    source: 'shared/client/body-mutations.ts',
    targets: [
      'packages/dsh-web-all/src/client/body-mutations.ts',
      'packages/dsh-usage/src/client/body-mutations.ts',
      // The plugin-manager toolbar is injected beside the official Plugins
      // page's "Installed" heading (the page declares no seat there), so it
      // re-seats itself with the same page-wide invalidation hub the sidebar
      // foot card uses instead of paying for a second body observer.
      'packages/dsh-plugin-manager/src/client/body-mutations.ts',
      // The task board hides the official automation-tasks sidebar row while
      // it is on, and the shell owns that row: it may mount or replace it at
      // any time, so the guard re-applies its write through the same hub
      // instead of paying for a second body observer.
      'packages/dsh-task-board/src/client/body-mutations.ts',
    ],
  },
  {
    // Child-process output capture: byte accumulation with a single decode so
    // a Windows console's code page (CP936/GBK) never becomes replacement
    // characters, and a character split across two `data` reads is restored.
    file: 'console-output.ts',
    source: 'shared/host/console-output.ts',
    targets: [
      'packages/dsh-plugin-manager/src/host/console-output.ts',
      'packages/dsh-update/src/console-output.ts',
    ],
  },
  {
    // Leaving the caller's async context: a Host mutation inside
    // `hmr.runExclusive` that writes an HMR-watched file (cordis.patch.yml)
    // makes the watcher's refresh re-enter the transaction and be refused with
    // "HMR transactions cannot be nested". A bare deferral does not detach -
    // see the module header - so the remote-web-ui LAN-bind write and the
    // plugin-manager set-enabled write schedule through this one resource
    // (#1751, #1754, #1816).
    file: 'detached-work.ts',
    source: 'shared/host/detached-work.ts',
    targets: [
      'packages/dsh-remote-web-ui/src/detached-work.ts',
      'packages/dsh-plugin-manager/src/host/detached-work.ts',
    ],
  },
]

/** One source-to-consumer copy step. */
export function copyEntries(root = REPO_ROOT) {
  return MANIFEST.flatMap(entry => entry.targets.map(target => ({
    source: join(root, entry.source),
    target: join(root, target),
    file: entry.file,
    sourceRel: entry.source,
  })))
}

/** Generated-file header prepended to every copy. */
export function headerFor(file, sourceRel = `shared/client/settings/${file}`) {
  const body = `Generated by scripts/sync-shared.mjs from ${sourceRel}. Do not edit this copy; edit the shared source and run "node scripts/sync-shared.mjs".`
  return file.endsWith('.css') ? `/* ${body} */` : `// ${body}`
}

/** Render a consumer copy from its shared source. */
export function renderCopy(sourceText, file, sourceRel) {
  return `${headerFor(file, sourceRel)}
${sourceText}`
}

/** Recover the shared source text from a rendered copy (undefined when the header is missing or mangled). */
export function stripHeader(rendered, file, sourceRel) {
  const header = headerFor(file, sourceRel)
  if (!rendered.startsWith(header)) return undefined
  return rendered.slice(header.length + 1)
}

/** Apply every copy step. Returns the number of rewritten files. */
export async function applySync(root = REPO_ROOT) {
  let written = 0
  for (const { source, target, file, sourceRel } of copyEntries(root)) {
    const sourceText = await readFile(source, 'utf8')
    const rendered = renderCopy(sourceText, file, sourceRel)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, rendered)
    written += 1
  }
  return written
}

/** Compare every copy against its source. Returns the drifted entries. */
export async function checkSync(root = REPO_ROOT) {
  const drift = []
  for (const { source, target, file, sourceRel } of copyEntries(root)) {
    const sourceText = await readFile(source, 'utf8')
    let rendered
    try {
      rendered = await readFile(target, 'utf8')
    } catch {
      drift.push({ target, reason: 'missing' })
      continue
    }
    const stripped = stripHeader(rendered, file, sourceRel)
    if (stripped === undefined) {
      drift.push({ target, reason: 'header missing or mangled' })
    } else if (stripped !== sourceText) {
      drift.push({ target, reason: 'content drifted from shared source' })
    }
  }
  return drift
}

/** Directory names that never hold a fan-out copy, skipped by the orphan walk. */
const ORPHAN_SKIP_DIRS = new Set(['.git', 'node_modules', '.wt', '.tmp', 'coverage', 'dist', 'lib', 'satellites', '.market-inputs'])

/** The line a rendered copy always starts with (see headerFor); CSS uses the block form. */
const GENERATED_HEADER = /^(?:\/\/|\/\*) Generated by scripts\/sync-shared\.mjs\b/

/**
 * Files under `dir` outside every skipped directory. Only the listing is
 * serial; the header reads below run in batches.
 */
async function walkFiles(dir, out = []) {
  const entries = await readdir(dir, { withFileTypes: true })
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (ORPHAN_SKIP_DIRS.has(entry.name)) continue
      await walkFiles(join(dir, entry.name), out)
    } else if (entry.isFile()) {
      out.push(join(dir, entry.name))
    }
  }
  return out
}

/**
 * A file's first line, from its first 512 bytes. The first line is the whole
 * definition of "carries the generated header": renderCopy prepends it and
 * stripHeader expects it there, so a header anywhere deeper is not a copy.
 */
async function firstLine(file) {
  const handle = await open(file, 'r')
  try {
    const buffer = Buffer.alloc(512)
    const { bytesRead } = await handle.read(buffer, 0, 512, 0)
    return buffer.toString('utf8', 0, bytesRead).split('\n', 1)[0]
  } finally {
    await handle.close()
  }
}

/**
 * Orphan generated copies: files that carry the generated header while no
 * manifest entry fans out to them. checkSync only ever looked at manifest
 * targets, so an unlisted copy drifted in silence (the shape reported by
 * session-charset-guard-1127). Manifest sources are exempt: they are the
 * origins, and shared/client/settings/settings-entry-form.ts carries a
 * self-referential header of its own.
 * Returns [{ file, line }] with repo-relative forward-slash paths, sorted;
 * line is 1 because the header sits on line 1 by construction.
 */
export async function checkOrphans(root = REPO_ROOT) {
  const normalizedRoot = resolve(root)
  const targets = new Set(copyEntries(normalizedRoot).map(entry => relative(normalizedRoot, entry.target).split('\\').join('/')))
  const sources = new Set(MANIFEST.map(entry => entry.source))
  const files = await walkFiles(normalizedRoot)
  const orphans = []
  // 64-wide batches: serialized Windows opens over the whole tree cost ~10s,
  // which is too slow for a gate people are meant to run.
  for (let i = 0; i < files.length; i += 64) {
    const batch = files.slice(i, i + 64)
    const firstLines = await Promise.all(batch.map(firstLine))
    for (let f = 0; f < batch.length; f++) {
      if (!GENERATED_HEADER.test(firstLines[f])) continue
      const rel = relative(normalizedRoot, batch[f]).split('\\').join('/')
      if (targets.has(rel) || sources.has(rel)) continue
      orphans.push({ file: rel, line: 1 })
    }
  }
  return orphans
}

async function main() {
  const mode = process.argv[2]
  if (mode === '--check') {
    // SYNC_SHARED_ROOT redirects both checks at a fixture tree (hermetic probe
    // tests); unset, everything below runs against this repository as before.
    const root = process.env.SYNC_SHARED_ROOT !== undefined ? resolve(process.env.SYNC_SHARED_ROOT) : REPO_ROOT
    const drift = await checkSync(root)
    if (drift.length > 0) {
      for (const entry of drift) {
        console.error(`[sync-shared] drift: ${entry.target} (${entry.reason})`)
      }
      console.error(`[sync-shared] ${drift.length} consumer copy(ies) out of sync; run "node scripts/sync-shared.mjs"`)
      process.exit(1)
    }
    const orphans = await checkOrphans(root)
    if (orphans.length > 0) {
      for (const entry of orphans) {
        console.error(`[sync-shared] orphan: ${entry.file}:${entry.line} carries the generated header but no manifest entry fans out to it`)
      }
      console.error(`[sync-shared] ${orphans.length} orphan generated copy(ies); add them to the MANIFEST and run "node scripts/sync-shared.mjs"`)
      process.exit(1)
    }
    console.log('[sync-shared] all consumer copies in sync')
    console.log('[sync-shared] no orphan generated copies')
    return
  }
  if (mode !== undefined) {
    console.error('usage: node scripts/sync-shared.mjs [--check]')
    process.exit(2)
  }
  const written = await applySync()
  console.log(`[sync-shared] wrote ${written} consumer copies`)
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main()
}
