import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Alchemy from "alchemy"
import * as Effect from "effect/Effect"
import { checkfuApiWorkers, publishDomainOnlyWhenRouted } from "../../../../alchemy.run.ts"
import { customDomains } from "../../src/CustomDomain.ts"
import SessionAdmissionTestWorkerLive, {
	SessionAdmissionTestWorker,
} from "./SessionAdmissionFixture.ts"

export default Alchemy.Stack(
	"SessionAdmissionFixture",
	{
		providers: Cloudflare.providers(),
		state: Alchemy.localState(),
	},
	Effect.map(SessionAdmissionTestWorker, (worker) => ({ url: worker.url })).pipe(
		Effect.provide([SessionAdmissionTestWorkerLive, ...checkfuApiWorkers]),
		publishDomainOnlyWhenRouted,
		(stack) => Effect.andThen(customDomains, stack),
	),
)
