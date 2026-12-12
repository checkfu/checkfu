import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Alchemy from "alchemy"
import * as Effect from "effect/Effect"
import { publishDomainOnlyWhenRouted } from "../../../../alchemy.run.ts"
import { ApiWorker } from "../../src/Api.ts"
import ContentWorkerLive from "../../src/Content/ContentWorker.ts"
import RepoWorkerLive from "../../src/Repo/RepoWorker.ts"
import TenantWorkerLive from "../../src/Tenant/TenantWorker.ts"
import { customDomains } from "../../src/CustomDomain.ts"
import InboundApiWorker from "./InboundApiWorker.ts"
import CatalogConnectionFixture from "./CatalogConnectionFixture.ts"

export default Alchemy.Stack(
	"CatalogConnectionFixture",
	{
		providers: Cloudflare.providers(),
		state: Alchemy.localState(),
	},
	Effect.gen(function* () {
		const api = yield* ApiWorker
		return { url: api.url }
	}).pipe(
		Effect.provide([
			CatalogConnectionFixture,
			ContentWorkerLive,
			TenantWorkerLive,
			RepoWorkerLive,
			InboundApiWorker,
		]),
		publishDomainOnlyWhenRouted,
		(stack) => Effect.andThen(customDomains, stack),
	),
)
