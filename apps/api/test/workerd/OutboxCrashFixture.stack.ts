import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Alchemy from "alchemy"
import * as Effect from "effect/Effect"
import OutboxCrashWorkerLive, { OutboxCrashWorker } from "./OutboxCrashFixture.ts"

export default Alchemy.Stack(
	"OutboxCrashFixture",
	{ providers: Cloudflare.providers(), state: Alchemy.localState() },
	Effect.gen(function* () {
		const worker = yield* OutboxCrashWorker
		return { url: worker.url }
	}).pipe(Effect.provide(OutboxCrashWorkerLive)),
)
