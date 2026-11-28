import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Alchemy from "alchemy"
import * as Effect from "effect/Effect"
import OAuthCustodyTestWorkerLive, { OAuthCustodyTestWorker } from "./OAuthCustodyFixture.ts"

export default Alchemy.Stack(
	"OAuthCustodyFixture",
	{ providers: Cloudflare.providers(), state: Alchemy.localState() },
	Effect.gen(function* () {
		const worker = yield* OAuthCustodyTestWorker
		return { url: worker.url }
	}).pipe(Effect.provide(OAuthCustodyTestWorkerLive)),
)
