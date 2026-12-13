import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Alchemy from "alchemy"
import * as Effect from "effect/Effect"
import LifecycleKillWorkerLive, { LifecycleKillWorker } from "./LifecycleKillFixture.ts"

export default Alchemy.Stack(
	"LifecycleKillFixture",
	{ providers: Cloudflare.providers(), state: Alchemy.localState() },
	Effect.gen(function* () {
		const worker = yield* LifecycleKillWorker
		return { url: worker.url }
	}).pipe(Effect.provide(LifecycleKillWorkerLive)),
)
