import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Alchemy from "alchemy"
import * as Effect from "effect/Effect"
import { ApiWorker } from "../../src/Api.ts"
import { customDomains } from "../../src/CustomDomain.ts"
import RepoWorkerLive from "../../src/Repo/RepoWorker.ts"
import TenantWorkerLive from "../../src/Tenant/TenantWorker.ts"
import ConnectSignInApiWorker from "./ConnectSignInApiWorker.ts"
import PiHarnessWithFixtureNetwork from "./OAuthPiHarnessWorker.ts"

export default Alchemy.Stack(
	"ConnectSignInSessionFixture",
	{
		providers: Cloudflare.providers(),
		state: Alchemy.localState(),
	},
	Effect.gen(function* () {
		const api = yield* ApiWorker
		return { url: api.url }
	}).pipe(
		Effect.provide([
			PiHarnessWithFixtureNetwork,
			TenantWorkerLive,
			RepoWorkerLive,
			ConnectSignInApiWorker,
		]),
		(stack) => Effect.andThen(customDomains, stack),
	),
)
