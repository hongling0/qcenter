import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    testTimeout: 15000,
  },
  plugins: [{
    name: 'local-js-to-ts',
    enforce: 'pre',
    resolveId(source, importer) {
      if (importer && source.startsWith('.') && source.endsWith('.js')) {
        return this.resolve(source.slice(0, -3) + '.ts', importer, { skipSelf: true });
      }
      return null;
    },
  }],
});
