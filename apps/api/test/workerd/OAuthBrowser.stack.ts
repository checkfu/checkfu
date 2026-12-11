import OAuthPiHarnessWorkerLive from "./OAuthPiHarnessWorker.ts"
import * as Cloudflare from "@alchemy.run/cloudflare"
import { providers as domainProviders } from "@alchemy.run/domain/Cloudflare"
import * as Alchemy from "alchemy"
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { fileURLToPath } from "node:url"
import { checkfuApiWorkers, publishDomainOnlyWhenRouted } from "../../../../alchemy.run.ts"
import { ApiWorker } from "../../src/Api.ts"
import { COMPATIBILITY_DATE } from "../../src/Compatibility.ts"
import { customDomains } from "../../src/CustomDomain.ts"

export default Alchemy.Stack(
	"OAuthBrowser",
	{
		providers: Layer.mergeAll(Cloudflare.providers(), domainProviders()),
		state: Alchemy.localState(),
	},
	Effect.gen(function* () {
		const api = yield* ApiWorker
		const app = yield* Cloudflare.Worker("App", {
			main: import.meta.resolve("../../../app/worker.ts"),
			compatibility: { date: COMPATIBILITY_DATE },
			observability: { enabled: false },
			env: {
				API: api,
				CHECKFU_PUBLIC_API_URL: api.url.as<string>(),
				CHECKFU_API_KEY: yield* Config.Redacted("CHECKFU_API_KEY"),
			},
			assets: {
				directory: fileURLToPath(new URL("../../../app/dist", import.meta.url)),
				notFoundHandling: "single-page-application",
				runWorkerFirst: ["/*", "!/assets/*"],
			},
		})
		yield* app.bind`owner authorization via ${api}`({
			bindings: [
				{ type: "service", name: "OWNER_API", service: api.workerName, props: { caller: "app" } },
			],
		})
		yield* Cloudflare.Worker("McpWorker", {
			main: import.meta.resolve("../../../mcp/src/Worker.ts"),
			compatibility: { date: COMPATIBILITY_DATE },
			observability: { enabled: false },
			env: { API: api },
		})
		const gateway = yield* Cloudflare.Worker("OAuthBrowserGateway", {
			main: import.meta.resolve("./OAuthBrowserGateway.ts"),
			compatibility: { date: COMPATIBILITY_DATE },
			observability: { enabled: false },
			env: { APP: app, API: api },
		})
		return { url: gateway.url }
	}).pipe(
		Effect.provide([
			checkfuApiWorkers[0],
			OAuthPiHarnessWorkerLive,
			checkfuApiWorkers[2],
			checkfuApiWorkers[3],
			checkfuApiWorkers[4],
		]),
		publishDomainOnlyWhenRouted,
		(stack) => Effect.andThen(customDomains, stack),
	),
)
