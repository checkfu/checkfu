import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Alchemy from "alchemy"
import * as Effect from "effect/Effect"
import PlacementFixtureLive, { PlacementFixture } from "./PlacementFixture.ts"

export default Alchemy.Stack(
	"PlacementFixture",
	{ providers: Cloudflare.providers(), state: Alchemy.localState() },
	Effect.gen(function* () {
		const worker = yield* PlacementFixture
		return { url: worker.url }
	}).pipe(Effect.provide(PlacementFixtureLive)),
)
