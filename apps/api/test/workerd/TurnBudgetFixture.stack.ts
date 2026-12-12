import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Alchemy from "alchemy"
import * as Effect from "effect/Effect"
import { ApiWorker } from "../../src/Api.ts"
import ApiWorkerLive from "../../src/ApiWorker.ts"
import { customDomains } from "../../src/CustomDomain.ts"
import RepoWorkerLive from "../../src/Repo/RepoWorker.ts"
import TenantWorkerLive from "../../src/Tenant/TenantWorker.ts"
import TurnBudgetSessionHostWorkerLive from "./TurnBudgetSessionHostWorker.ts"

export default Alchemy.Stack(
	"TurnBudgetFixture",
	{
		providers: Cloudflare.providers(),
		state: Alchemy.localState(),
	},
	Effect.gen(function* () {
		const context = yield* Alchemy.AlchemyContext
		if (!context.dev) {
			return yield* Effect.die(new Error("The turn budget fixture runs locally."))
		}
		const api = yield* ApiWorker
		return { url: api.url }
	}).pipe(
		Effect.provide([
			TurnBudgetSessionHostWorkerLive,
			ApiWorkerLive,
			TenantWorkerLive,
			RepoWorkerLive,
		]),
		(stack) => Effect.andThen(customDomains, stack),
	),
)
