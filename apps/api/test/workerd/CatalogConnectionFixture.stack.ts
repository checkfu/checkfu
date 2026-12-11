import * as Cloudflare from "@alchemy.run/cloudflare"
import { providers as domainProviders } from "@alchemy.run/domain/Cloudflare"
import * as Alchemy from "alchemy"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { checkfuApiWorkers, publishDomainOnlyWhenRouted } from "../../../../alchemy.run.ts"
import { ApiWorker } from "../../src/Api.ts"
import { customDomains } from "../../src/CustomDomain.ts"
import InboundApiWorker from "./InboundApiWorker.ts"
import CatalogConnectionFixture from "./CatalogConnectionFixture.ts"
import UnusedAlternateHarness from "./UnusedAlternateHarness.ts"

export default Alchemy.Stack(
	"CatalogConnectionFixture",
	{
		providers: Layer.mergeAll(Cloudflare.providers(), domainProviders()),
		state: Alchemy.localState(),
	},
	Effect.gen(function* () {
		const api = yield* ApiWorker
		return { url: api.url }
	}).pipe(
		Effect.provide([
			UnusedAlternateHarness,
			CatalogConnectionFixture,
			checkfuApiWorkers[2],
			checkfuApiWorkers[4],
			InboundApiWorker,
		]),
		publishDomainOnlyWhenRouted,
		(stack) => Effect.andThen(customDomains, stack),
	),
)
