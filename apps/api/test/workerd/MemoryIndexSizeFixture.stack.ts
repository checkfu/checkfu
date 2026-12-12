import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Alchemy from "alchemy"
import * as Effect from "effect/Effect"
import MemoryIndexSizeWorkerLive, { MemoryIndexSizeWorker } from "./MemoryIndexSizeFixture.ts"

export default Alchemy.Stack(
	"MemoryIndexSizeFixture",
	{
		providers: Cloudflare.providers(),
		state: Alchemy.localState(),
	},
	Effect.map(MemoryIndexSizeWorker, (worker) => ({ url: worker.url })).pipe(
		Effect.provide(MemoryIndexSizeWorkerLive),
	),
)
