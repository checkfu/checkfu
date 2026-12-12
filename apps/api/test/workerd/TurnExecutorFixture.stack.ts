import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Alchemy from "alchemy"
import * as Effect from "effect/Effect"
import { customDomains } from "../../src/CustomDomain.ts"
import SessionHostWorkerLive from "../../src/Harness/SessionHostWorker.ts"
import RepoWorkerLive from "../../src/Repo/RepoWorker.ts"
import TenantWorkerLive from "../../src/Tenant/TenantWorker.ts"
import TurnExecutorApiWorker from "./TurnExecutorApiWorker.ts"
import TurnExecutorTestWorkerLive, { TurnExecutorTestWorker } from "./TurnExecutorFixture.ts"

export default Alchemy.Stack(
	"TurnExecutorFixture",
	{
		providers: Cloudflare.providers(),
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
			SessionHostWorkerLive,
			TenantWorkerLive,
			RepoWorkerLive,
			TurnExecutorApiWorker,
		]),
		(stack) => Effect.andThen(customDomains, stack),
	),
)
