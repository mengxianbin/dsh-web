import tsconfigPaths from 'vite-tsconfig-paths'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  plugins: [tsconfigPaths({
    projects: [
      './tsconfig.vitest.json',
      // freeze-out-fsm-1216 Phase B: route specs in this package reach back
      // into dsh-task-fsm (serve helpers / makeTaskFsmRoutes); those files
      // import `dsh-session-freeze` BY NAME, which only resolves when the
      // sibling's own tsconfig paths cover them as importers.
      '../dsh-task-fsm/tsconfig.vitest.json',
    ],
  })],
  test: {
    include: ['tests/**/*.spec.ts', 'tests/**/*.spec.tsx'],
    pool: 'forks',
    environment: 'node',
  },
})
