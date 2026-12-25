import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Alchemy from "alchemy"
import * as Effect from "effect/Effect"
import RunSpendReportWorkerLive, { RunSpendReportWorker } from "./RunSpendReportFixture.ts"

export default Alchemy.Stack(
	"RunSpendReportFixture",
	{ providers: Cloudflare.providers(), state: Alchemy.localState() },
	Effect.gen(function* () {
		const worker = yield* RunSpendReportWorker
		return { url: worker.url }
	}).pipe(Effect.provide(RunSpendReportWorkerLive)),
)
