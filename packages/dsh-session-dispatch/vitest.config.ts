import tsconfigPaths from 'vite-tsconfig-paths'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  plugins: [tsconfigPaths({
    projects: [
      './tsconfig.vitest.json',
      // fsm-retire L8b 批3a: redispatch-leg.spec once pulled dsh-task-fsm
      // SOURCES in (REAL routes × leg e2e); those imports dropped in 批3c and
      // the sibling project row went with them in 批4. The freeze sibling
      // stays: dispatch tests resolve freeze BY NAME through its own
      // tsconfig paths (no package dep).
      '../dsh-session-freeze/tsconfig.vitest.json',
    ],
  })],
  test: {
    include: ['tests/**/*.spec.ts'],
    pool: 'forks',
    environment: 'node',
  },
})
