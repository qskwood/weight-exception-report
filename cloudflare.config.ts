import { bindings, defineConfig, triggers } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		name: "weight-feed",
		compatibilityDate: "2026-12-17",
		entrypoint,
		observability: {
			enabled: true,
			logs: { enabled: true },
			traces: { enabled: true, headSamplingRate: 0.05 },
			issues: { enabled: true },
		},
		// 6:30 AM in Chicago on the 1st: 11:30 UTC in summer, 12:30 in winter.
		// The code skips the other one. Change these hours if TIMEZONE changes.
		triggers: [triggers.scheduled({ schedule: "30 11,12 1 * *" })],
		env: {
			EMAIL: bindings.sendEmail(),
			// The sender. A secret only to keep your subdomain out of the repository.
			REPORT_FROM: bindings.secret(),
			// Must be a verified destination address in Cloudflare Email.
			REPORT_TO: bindings.secret(),
			// Created automatically on the first deploy.
			DB: bindings.d1({ name: "weight-feed" }),
			// Sent by HC Webhook when it posts data.
			INGEST_TOKEN: bindings.secret(),
			TIMEZONE: bindings.text("America/Chicago"),
		},
	},
});
