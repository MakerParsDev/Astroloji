// Root Vitest config so backend tests can run from the repository root
// (for example `npx vitest run tests/utils/validators.test.ts`).
// It mirrors backend/vitest.config.ts, with paths rooted at backend/.
// A plain-object export is used instead of defineConfig so the config
// loads even when Vitest itself comes from `npx` rather than a local
// node_modules install at the repository root.
export default {
  test: {
    environment: 'node',
    globals: true,
    include: ['backend/tests/**/*.test.ts'],
    exclude: ['**/node_modules/**', 'backend/tests/runtime/**/*.test.ts']
  },
  resolve: {
    alias: {
      '@': new URL('./backend/src', import.meta.url).pathname,
      'cloudflare:workers': new URL(
        './backend/tests/helpers/cloudflareWorkersShim.ts',
        import.meta.url
      ).pathname
    }
  }
};
