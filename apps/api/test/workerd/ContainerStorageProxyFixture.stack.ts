import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Alchemy from "alchemy"
import * as Effect from "effect/Effect"
import ApiWorkerLive from "../../src/ApiWorker.ts"
import { customDomains } from "../../src/CustomDomain.ts"
import { SessionHostWorker } from "../../src/Harness/SessionHost.ts"
import RepoWorkerLive from "../../src/Repo/RepoWorker.ts"
import TenantWorkerLive from "../../src/Tenant/TenantWorker.ts"
import ContainerStorageProxyWorkerLive from "./ContainerStorageProxyWorker.ts"

export default Alchemy.Stack(
	"ContainerStorageProxyFixture",
	{
		providers: Cloudflare.providers(),
		state: Alchemy.localState(),
	},
	Effect.gen(function* () {
		const context = yield* Alchemy.AlchemyContext
		if (!context.dev) {
			return yield* Effect.die(new Error("The container storage proxy fixture runs locally."))
		}
		const host = yield* SessionHostWorker
		return { url: host.url }
	}).pipe(
		Effect.provide([
			ContainerStorageProxyWorkerLive,
			ApiWorkerLive,
			TenantWorkerLive,
			RepoWorkerLive,
		]),
		(stack) => Effect.andThen(customDomains, stack),
	),
)
