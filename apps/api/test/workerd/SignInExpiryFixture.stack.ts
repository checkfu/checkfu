import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Alchemy from "alchemy"
import * as Effect from "effect/Effect"
import SignInExpiryApiLive, { SignInExpiryApi } from "./SignInExpiryApi.ts"
import SignInExpiryWorkerLive, { SignInExpiryWorker } from "./SignInExpiryFixture.ts"

export default Alchemy.Stack(
	"SignInExpiryFixture",
	{ providers: Cloudflare.providers(), state: Alchemy.localState() },
	Effect.gen(function* () {
		yield* SignInExpiryApi
		const worker = yield* SignInExpiryWorker
		return { url: worker.url }
	}).pipe(Effect.provide([SignInExpiryApiLive, SignInExpiryWorkerLive])),
)
