import * as Cloudflare from "@alchemy.run/cloudflare"
import { providers as domainProviders } from "@alchemy.run/domain/Cloudflare"
import * as Alchemy from "alchemy"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { checkfuApiWorkers, publishDomainOnlyWhenRouted } from "../../../../alchemy.run.ts"
import { ApiWorker } from "../../src/Api.ts"
import { COMPATIBILITY_DATE } from "../../src/Compatibility.ts"
import { customDomains } from "../../src/CustomDomain.ts"
import InboundApiWorker from "./InboundApiWorker.ts"
import UnusedAlternateHarness from "./UnusedAlternateHarness.ts"

export default Alchemy.Stack(
	"InboundFixture",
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
			UnusedAlternateHarness,
			checkfuApiWorkers[1],
			checkfuApiWorkers[2],
			checkfuApiWorkers[4],
			InboundApiWorker,
		]),
		publishDomainOnlyWhenRouted,
		(stack) => Effect.andThen(customDomains, stack),
	),
)
