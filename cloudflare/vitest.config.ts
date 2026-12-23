import { cloudflareTest } from '@cloudflare/vitest-pool-workers'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  plugins: [
    cloudflareTest({
      main: './src/index.ts',
      miniflare: {
        compatibilityDate: '2026-08-01',
        durableObjects: { RELAY: { className: 'Relay', useSQLite: true } },
        bindings: { SESSION_TTL_MS: '400', PAIRINGS_PER_MINUTE: '3' },
      },
    }),
  ],
})
