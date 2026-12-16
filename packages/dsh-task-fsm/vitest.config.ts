import tsconfigPaths from 'vite-tsconfig-paths'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  plugins: [tsconfigPaths({
    projects: [
      './tsconfig.vitest.json',
      // freeze-out-fsm-1216 Phase B: tests in this package reach the moved
      // freeze fixture/sources across the package boundary; those files carry
      // the name-seam imports (`dsh-task-fsm/src/*`), which only resolve when
      // the sibling's own tsconfig paths cover them as importers.
      '../dsh-session-freeze/tsconfig.vitest.json',
    ],
  })],
  test: {
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx', 'tests/**/*.spec.ts', 'tests/**/*.spec.tsx'],
    pool: 'forks',
    environment: 'node',
    server: {
      deps: {
        inline: [/@deepseek-ai\//],
      },
    },
  },
})
