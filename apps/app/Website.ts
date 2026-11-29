import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import { ApiWorker } from "../api/src/Api.ts"
import { COMPATIBILITY_DATE } from "../api/src/Compatibility.ts"

export const dashboard = Effect.gen(function* () {
	const api = yield* ApiWorker
	const dashboardKey = yield* Config.option(Config.Redacted("CHECKFU_API_KEY"))
	const app = yield* Cloudflare.Website.Vite("App", {
		rootDir: import.meta.dirname,
		main: "worker.ts",
		compatibility: { date: COMPATIBILITY_DATE },
		observability: { enabled: true, logs: { enabled: true, invocationLogs: false } },
		env: {
			API: api,
			CHECKFU_PUBLIC_API_URL: api.url.as<string>(),
			...Option.match(dashboardKey, {
				onNone: () => ({}),
				onSome: (key) => ({ CHECKFU_API_KEY: key }),
			}),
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
