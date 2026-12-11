import * as Cloudflare from "@alchemy.run/cloudflare"
import { providers as domainProviders } from "@alchemy.run/domain/Cloudflare"
import * as Alchemy from "alchemy"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { checkfuApiWorkers, publishDomainOnlyWhenRouted } from "../../../../alchemy.run.ts"
import { ApiWorker } from "../../src/Api.ts"
import { COMPATIBILITY_DATE } from "../../src/Compatibility.ts"
import { customDomains } from "../../src/CustomDomain.ts"
import PiHarnessWithFixtureNetwork from "./OAuthPiHarnessWorker.ts"

export const providerCredentialsFixture = (name: string, alternateHarness = checkfuApiWorkers[0]) =>
	Alchemy.Stack(
		name,
		{
			providers: Layer.mergeAll(Cloudflare.providers(), domainProviders()),
			state: Alchemy.localState(),
		},
		Effect.gen(function* () {
			const api = yield* ApiWorker
			yield* Cloudflare.Worker("McpWorker", {
				main: import.meta.resolve("../../../mcp/src/Worker.ts"),
				compatibility: { date: COMPATIBILITY_DATE },
				observability: { enabled: false },
				env: { API: api },
			})
			return { url: api.url }
		}).pipe(
			Effect.provide([
				alternateHarness,
				PiHarnessWithFixtureNetwork,
				checkfuApiWorkers[2],
				checkfuApiWorkers[3],
				checkfuApiWorkers[4],
			]),
			publishDomainOnlyWhenRouted,
			(stack) => Effect.andThen(customDomains, stack),
		),
	)

export default providerCredentialsFixture("ProviderCredentialsFixture")
