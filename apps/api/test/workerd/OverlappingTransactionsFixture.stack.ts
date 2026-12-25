import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Alchemy from "alchemy"
import * as Effect from "effect/Effect"
import OverlappingTransactionsWorkerLive, {
	OverlappingTransactionsWorker,
} from "./OverlappingTransactionsFixture.ts"

export default Alchemy.Stack(
	"OverlappingTransactionsFixture",
	{
		providers: Cloudflare.providers(),
		state: Alchemy.localState(),
	},
	Effect.map(OverlappingTransactionsWorker, (worker) => ({ url: worker.url })).pipe(
		Effect.provide(OverlappingTransactionsWorkerLive),
	),
)
