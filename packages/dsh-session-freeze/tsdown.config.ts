/**
 * Build config for the freeze chain: node-half lib/ + the browser face —
 * the shared preset picks `src/client/index.ts` up automatically once it
 * exists (the `existsSync` probe in shared/tsdown.client.ts; L8b 批3d client
 * 迁入), so no call-site change is needed for the client pass.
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
