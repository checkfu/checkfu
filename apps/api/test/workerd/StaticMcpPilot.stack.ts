import * as Cloudflare from "@alchemy.run/cloudflare"
import { providers as domainProviders } from "@alchemy.run/domain/Cloudflare"
import * as Alchemy from "alchemy"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { checkfuApiWorkers, publishDomainOnlyWhenRouted } from "../../../../alchemy.run.ts"
import { ApiWorker } from "../../src/Api.ts"
import { customDomains } from "../../src/CustomDomain.ts"

export default Alchemy.Stack(
	"StaticMcpPilot",
	{
		providers: Layer.mergeAll(Cloudflare.providers(), domainProviders()),
		state: Alchemy.localState(),
	},
	Effect.gen(function* () {
		if (!(yield* Alchemy.AlchemyContext).dev) {
			return yield* Effect.die(new Error("The static MCP pilot runs locally."))
		}
		const api = yield* ApiWorker
		return { url: api.url }
	}).pipe(Effect.provide([...checkfuApiWorkers]), publishDomainOnlyWhenRouted, (stack) =>
		Effect.andThen(customDomains, stack),
	),
)
