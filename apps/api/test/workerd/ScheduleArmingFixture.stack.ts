import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Alchemy from "alchemy"
import * as Effect from "effect/Effect"
import ScheduleArmingFixtureLive, { ScheduleArmingFixture } from "./ScheduleArmingFixture.ts"

export default Alchemy.Stack(
	"ScheduleArmingFixture",
	{
		providers: Cloudflare.providers(),
		state: Alchemy.localState(),
	},
	Effect.gen(function* () {
		const worker = yield* ScheduleArmingFixture
		return { url: worker.url }
	}).pipe(Effect.provide(ScheduleArmingFixtureLive)),
)
