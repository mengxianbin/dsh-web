import tsconfigPaths from 'vite-tsconfig-paths'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  plugins: [tsconfigPaths({
    projects: [
      './tsconfig.vitest.json',
      // fsm-retire L8b 批3a: redispatch-leg.spec pulls dsh-task-fsm SOURCES in
      // (REAL routes × leg e2e). Those files resolve their siblings BY NAME
      // through their own tsconfig paths (freeze-out-fsm-1216 Phase B — no
      // package dep), so the sibling projects must be visible here as
      // importers — same mirror FSM's own vitest config carries for freeze.
      // Dropped with the FSM imports in 批3c.
      '../dsh-task-fsm/tsconfig.vitest.json',
      '../dsh-session-freeze/tsconfig.vitest.json',
    ],
  })],
  test: {
    include: ['tests/**/*.spec.ts'],
    pool: 'forks',
    environment: 'node',
  },
})
