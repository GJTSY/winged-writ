import { defineConfig } from 'tsup'

export default defineConfig({
  entry: { skilldeck: 'src/cli/index.ts' },
  format: ['cjs'],
  platform: 'node',
  target: 'node22',
  outDir: 'dist/cli',
  clean: true,
  splitting: false,
  sourcemap: true,
  banner: { js: '#!/usr/bin/env node' },
  outExtension: () => ({ js: '.cjs' }),
  noExternal: [/.*/],
  external: ['electron'],
  esbuildOptions(options) {
    options.logLevel = 'warning'
  }
})
