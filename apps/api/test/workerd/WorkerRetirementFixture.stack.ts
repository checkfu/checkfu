import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Alchemy from "alchemy"
import * as Effect from "effect/Effect"
import WorkerRetirementFixtureLive, { WorkerRetirementFixture } from "./WorkerRetirementFixture.ts"

export default Alchemy.Stack(
	"WorkerRetirementFixture",
	{ providers: Cloudflare.providers(), state: Alchemy.localState() },
	Effect.gen(function* () {
		const worker = yield* WorkerRetirementFixture
		return { url: worker.url }
	}).pipe(Effect.provide(WorkerRetirementFixtureLive)),
)
