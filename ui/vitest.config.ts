import { svelteTesting } from '@testing-library/svelte/vite'
import { defineConfig, mergeConfig } from 'vitest/config'
import viteConfig from './vite.config.ts'

export default defineConfig(env => mergeConfig(viteConfig(env), {
  plugins: [svelteTesting()],
  test: {
    environment: 'jsdom',
    // vmThreads avoids re-creating jsdom per file while keeping per-file module isolation.
    pool: 'vmThreads',
    // Node 25+ ships its own localStorage, which shadows jsdom's.
    execArgv: ['--no-experimental-webstorage'],
    environmentOptions: { jsdom: { url: 'http://localhost:4141/dashboard' } },
    include: ['src/**/*.test.ts'],
    setupFiles: ['./src/test/setup.ts'],
    clearMocks: true,
    restoreMocks: true,
    unstubGlobals: true,
  },
}))
