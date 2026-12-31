import { defineConfig } from 'vitest/config';
import path from 'path';

export default defineConfig({
  resolve: {
    alias: {
      '@': path.resolve(__dirname, 'src'),
    },
  },
  test: {
    environment: 'node',
    setupFiles: ['./tests/setup.ts'],
    include: ['tests/**/*.test.ts'],
    testTimeout: 15000,
    // The integration/e2e files import the whole router graph inside beforeEach
    // (vi.resetModules is required — route modules capture state at import).
    // Under load the full import chain takes longer than the default 10s.
    hookTimeout: 60000,
  },
});
