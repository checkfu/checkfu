import * as Cloudflare from "@alchemy.run/cloudflare"
import type { Output } from "alchemy"
import type { Redacted } from "effect/Redacted"
import * as Effect from "effect/Effect"
import { ApiWorker } from "../api/src/Api.ts"
import { COMPATIBILITY_DATE } from "../api/src/Compatibility.ts"

export const dashboard = (secret: Output<Redacted<string>>, mcp: Cloudflare.Worker) =>
	Effect.gen(function* () {
		const api = yield* ApiWorker

		const app = yield* Cloudflare.Website.Vite("App", {
			rootDir: import.meta.dirname,
			main: "worker.ts",
			compatibility: { date: COMPATIBILITY_DATE },
			observability: { enabled: true, logs: { enabled: true, invocationLogs: false } },
			env: {
				API: api,
				MCP: mcp,
				CHECKFU_PUBLIC_API_URL: api.url.as<string>(),
				CHECKFU_DASHBOARD_SECRET: secret,
			},
			assets: {
				notFoundHandling: "single-page-application",
				runWorkerFirst: ["/*", "!/assets/*"],
			},
			dev: { port: 1340 },
		})
		yield* app.bind`owner authorization via ${api}`({
			bindings: [
				{ type: "service", name: "OWNER_API", service: api.workerName, props: { caller: "app" } },
			],
		})
		return app
	})
