import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vite-plus";

export default defineConfig({
	plugins: [
		cloudflareTest({
			config: true,
			// Test values, so the tests don't depend on your .dev.vars.
			miniflare: {
				bindings: {
					INGEST_TOKEN: "test-ingest",
					REPORT_FROM: "weight-feed@example.com",
					REPORT_TO: "test@example.com",
				},
			},
		}),
	],
});
