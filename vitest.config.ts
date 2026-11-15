import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
	resolve: {
		alias: {
			// `obsidian` publishes typings only, so the workspace-layer modules
			// that import `TFile` at runtime cannot load in Node. The stub lets
			// their logic be tested; type-only imports are erased and unaffected.
			obsidian: fileURLToPath(new URL('./tests/helpers/obsidian-stub.ts', import.meta.url)),
		},
	},
	test: {
		environment: 'node',
		setupFiles: ['./tests/setup.ts'],
		include: ['tests/**/*.test.ts'],
		reporters: ['default'],
	},
});
