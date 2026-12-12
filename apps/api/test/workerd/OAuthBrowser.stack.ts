import OAuthPiHarnessWorkerLive from "./OAuthPiHarnessWorker.ts"
import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Alchemy from "alchemy"
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import { fileURLToPath } from "node:url"
import { publishDomainOnlyWhenRouted } from "../../../../alchemy.run.ts"
import { ApiWorker } from "../../src/Api.ts"
import ApiWorkerLive from "../../src/ApiWorker.ts"
import { COMPATIBILITY_DATE } from "../../src/Compatibility.ts"
import ContentWorkerLive from "../../src/Content/ContentWorker.ts"
import { customDomains } from "../../src/CustomDomain.ts"
import RepoWorkerLive from "../../src/Repo/RepoWorker.ts"
import TenantWorkerLive from "../../src/Tenant/TenantWorker.ts"

export default Alchemy.Stack(
	"OAuthBrowser",
	{
		providers: Cloudflare.providers(),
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
			OAuthPiHarnessWorkerLive,
			ContentWorkerLive,
			ApiWorkerLive,
			TenantWorkerLive,
			RepoWorkerLive,
		]),
		publishDomainOnlyWhenRouted,
		(stack) => Effect.andThen(customDomains, stack),
	),
)
