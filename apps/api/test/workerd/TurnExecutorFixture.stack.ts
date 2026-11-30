import * as Cloudflare from "@alchemy.run/cloudflare"
import { providers as domainProviders } from "@alchemy.run/domain/Cloudflare"
import * as Alchemy from "alchemy"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { checkfuApiWorkers, publishDomainOnlyWhenRouted } from "../../../../alchemy.run.ts"
import { customDomains } from "../../src/CustomDomain.ts"
import TurnExecutorApiWorker from "./TurnExecutorApiWorker.ts"
import TurnExecutorTestWorkerLive, { TurnExecutorTestWorker } from "./TurnExecutorFixture.ts"

const [alternateHarness, piHarness, contentWorker] = checkfuApiWorkers

export default Alchemy.Stack(
	"TurnExecutorFixture",
	{
		providers: Layer.mergeAll(Cloudflare.providers(), domainProviders()),
		state: Alchemy.localState(),
	},
	Effect.gen(function* () {
		const context = yield* Alchemy.AlchemyContext
		if (!context.dev) {
			return yield* Effect.die(new Error("The turn executor fixture runs locally."))
		}
		const worker = yield* TurnExecutorTestWorker
		return { url: worker.url }
	}).pipe(
		Effect.provide([
			TurnExecutorTestWorkerLive,
			alternateHarness,
			piHarness,
			contentWorker,
			TurnExecutorApiWorker,
		]),
		publishDomainOnlyWhenRouted,
		(stack) => Effect.andThen(customDomains, stack),
	),
)
