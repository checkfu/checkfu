import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Alchemy from "alchemy"
import * as Effect from "effect/Effect"
import StorageLimitsWorkerLive, { StorageLimitsWorker } from "./StorageLimitsFixture.ts"

export default Alchemy.Stack(
	"StorageLimitsFixture",
	{
		providers: Cloudflare.providers(),
		state: Alchemy.localState(),
	},
	Effect.map(StorageLimitsWorker, (worker) => ({ url: worker.url })).pipe(
		Effect.provide(StorageLimitsWorkerLive),
	),
)
