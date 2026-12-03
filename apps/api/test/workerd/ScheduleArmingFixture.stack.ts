import * as Cloudflare from "@alchemy.run/cloudflare"
import { providers as domainProviders } from "@alchemy.run/domain/Cloudflare"
import * as Alchemy from "alchemy"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import ScheduleArmingFixtureLive, { ScheduleArmingFixture } from "./ScheduleArmingFixture.ts"

export default Alchemy.Stack(
	"ScheduleArmingFixture",
	{
		providers: Layer.mergeAll(Cloudflare.providers(), domainProviders()),
		state: Alchemy.localState(),
	},
	Effect.gen(function* () {
		const worker = yield* ScheduleArmingFixture
		return { url: worker.url }
	}).pipe(Effect.provide(ScheduleArmingFixtureLive)),
)
