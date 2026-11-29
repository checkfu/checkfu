import OAuthPiHarnessWorkerLive from "./OAuthPiHarnessWorker.ts"
import * as Cloudflare from "@alchemy.run/cloudflare"
import { providers as domainProviders } from "@alchemy.run/domain/Cloudflare"
import * as Alchemy from "alchemy"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { checkfuApiWorkers, publishDomainOnlyWhenRouted } from "../../../../alchemy.run.ts"
import { dashboard } from "../../../app/Website.ts"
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
		const app = yield* dashboard
		const api = yield* ApiWorker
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
		]),
		publishDomainOnlyWhenRouted,
		(stack) => Effect.andThen(customDomains, stack),
	),
)
