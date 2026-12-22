import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { svelte } from '@sveltejs/vite-plugin-svelte'
import { defineConfig } from 'vite'
import { dashboardMockPlugin } from './mock-server.ts'

const repoRoot = fileURLToPath(new URL('../', import.meta.url))

export default defineConfig(({ command }) => {
  const mockPlugin = command === 'serve' ? dashboardMockPlugin(process.env.UI_MOCK) : null
  return {
    root: fileURLToPath(new URL('.', import.meta.url)),
    base: '/dashboard/',
    plugins: [
      // Component CSS stays external (emitCss default): the CSP blocks injected <style>.
      // fragments 'tree' builds DOM nodes without <template>.innerHTML; it measured ~50 B gzip
      // smaller than the default 'html' and needs no Trusted Types allowance.
      // cssHash: enabled for production builds only (avoids Svelte's dev HMR warning while keeping
      // a 6-character scoped class instead of `svelte-xxxxxxx` in the embedded bundle).
      svelte({
        configFile: false,
        compilerOptions: {
          runes: true,
          discloseVersion: false,
          fragments: 'tree',
          ...(command === 'build' ? { cssHash: ({ hash, css }: { hash: (input: string) => string, css: string }) => `s${hash(css).slice(-5)}` } : {}),
        },
      }),
      ...(mockPlugin ? [mockPlugin] : []),
    ],
    resolve: {
      alias: {
        '@contract': fileURLToPath(new URL('../src/slices/dashboard/contract.ts', import.meta.url)),
      },
    },
    server: {
      host: '127.0.0.1',
      fs: { allow: [repoRoot] },
      // Object form without changeOrigin: Host and Origin pass through unchanged,
      // so the Dashboard's same-origin guard needs no relaxation.
      ...(mockPlugin ? {} : { proxy: { '/dashboard/api': { target: 'http://127.0.0.1:4141' } } }),
    },
    build: {
      outDir: 'dist',
      emptyOutDir: true,
      assetsInlineLimit: 0,
      cssCodeSplit: false,
      modulePreload: false,
      sourcemap: false,
      rolldownOptions: {
        output: {
          codeSplitting: false,
          entryFileNames: 'assets/app.js',
          assetFileNames: 'assets/app[extname]',
        },
      },
    },
  }
})
