import * as Cloudflare from "@alchemy.run/cloudflare"
import { providers as domainProviders } from "@alchemy.run/domain/Cloudflare"
import * as Alchemy from "alchemy"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import MemoryIndexSizeWorkerLive, { MemoryIndexSizeWorker } from "./MemoryIndexSizeFixture.ts"

export default Alchemy.Stack(
	"MemoryIndexSizeFixture",
	{
		providers: Layer.mergeAll(Cloudflare.providers(), domainProviders()),
		state: Alchemy.localState(),
	},
	Effect.map(MemoryIndexSizeWorker, (worker) => ({ url: worker.url })).pipe(
		Effect.provide(MemoryIndexSizeWorkerLive),
	),
)
