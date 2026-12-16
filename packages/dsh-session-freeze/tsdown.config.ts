/**
 * Host-only build config for the freeze chain: node-half lib/ only (no
 * src/client entry, so the shared preset skips the browser face).
 */
import { clientBundle } from '../../shared/tsdown.client.ts'

export default clientBundle('dsh-session-freeze', ['src/index.ts'], {
  libExternal: [
    '@deepseek-ai/dsh-host-webserver',
    // `@deepseek-ai/dsh-session` is a runtime value import (pluginRecordOf /
    // SessionSeq) resolved from the Host's module table — external, never
    // inlined (same stance as dsh-session-dispatch / the archive plugin).
    '@deepseek-ai/dsh-session',
  ],
})
