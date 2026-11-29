import * as Cloudflare from "@alchemy.run/cloudflare"
import { providers as domainProviders } from "@alchemy.run/domain/Cloudflare"
import * as Alchemy from "alchemy"
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { checkfuApiWorkers, publishDomainOnlyWhenRouted } from "../../../../alchemy.run.ts"
import { dashboard } from "../../../app/Website.ts"
import { ApiWorker } from "../../src/Api.ts"
import { COMPATIBILITY_DATE } from "../../src/Compatibility.ts"
import { ConnectionNetwork } from "../../src/Connection/Connection.do.ts"
import { customDomains } from "../../src/CustomDomain.ts"

const providerNetwork = Layer.effect(
	ConnectionNetwork,
	Effect.gen(function* () {
		const proxy = yield* Config.String("OAUTH_PROVIDER_URL")
		return (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
			const request = new Request(input, init)
			const headers = new Headers(request.headers)
			headers.set("x-fixture-provider-url", request.url)
			return fetch(new Request(new Request(proxy, request), { headers }))
		}
	}),
)

export default Alchemy.Stack(
	"OAuthBrowser",
	{
		providers: Layer.mergeAll(Cloudflare.providers(), domainProviders()),
		state: Alchemy.localState(),
	},
	Effect.gen(function* () {
		const app = yield* dashboard
		const api = yield* ApiWorker
		const gateway = yield* Cloudflare.Worker("OAuthBrowserGateway", {
			main: import.meta.resolve("./OAuthBrowserGateway.ts"),
			compatibility: { date: COMPATIBILITY_DATE },
			observability: { enabled: false },
			env: { APP: app, API: api },
		})
		return { url: gateway.url }
	}).pipe(
		Effect.provide([...checkfuApiWorkers]),
		Effect.provide(providerNetwork),
		publishDomainOnlyWhenRouted,
		(stack) => Effect.andThen(customDomains, stack),
	),
)
