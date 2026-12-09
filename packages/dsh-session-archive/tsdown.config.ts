import { clientBundle } from '../../shared/tsdown.client.ts'

// The node half gains a second entry: the seal-state worker script
// (seal-light-host-state-1109 护栏 ②) ships as its own lib file so
// `computeSealInWorker` can spawn it beside the built plugin module.
// The third source's transcript worker (archive-stall-fix-1209 ②) ships the
// same way, so `transcriptTaskRefInWorker` resolves it beside the built module.
// `@deepseek-ai/dsh-session` is a runtime value import (appendPluginRecord /
// pluginRecordOf) resolved from the Host's module table — external, never inlined.
export default clientBundle('@linxin666/dsh-session-archive', [
  'src/index.ts',
  'src/host/seal-compute-worker.ts',
  'src/host/transcript-taskref-worker.ts',
], {
  libExternal: ['@deepseek-ai/dsh-session'],
})
