import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Domain from "@alchemy.run/domain"
import * as Clock from "effect/Clock"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import { COMPATIBILITY_DATE } from "../../src/Compatibility.ts"
import { PlacedDurableObjects } from "../../src/PlacedDurableObjects.ts"

class Fired extends Domain.Event("Fired") {}
class Fire extends Domain.Command("Fire", {
	input: { counter: Schema.String },
	events: [Fired],
}) {}
class Counter extends Domain.Aggregate("Counter", {
	id: Schema.String,
	state: Schema.Struct({ runs: Schema.Int }),
	initial: { runs: 0 },
	commands: [Fire],
	keyOf: ({ counter }) => counter,
	decide: { Fire: () => [new Fired()] },
	evolve: { Fired: ({ runs }) => ({ runs: runs + 1 }) },
}) {}
class ScheduleArmingModel extends Domain.Model("ScheduleArming", { aggregates: [Counter] }) {}

const services = ScheduleArmingModel.layer(Layer.empty).pipe(
	Layer.provide(PlacedDurableObjects),
	Layer.provide(SecureRandom.layerWebCrypto),
)

export class ScheduleArmingFixture extends Cloudflare.Worker<
	ScheduleArmingFixture,
	Record<never, never>
>()("ScheduleArmingFixture") {}

export default ScheduleArmingFixture.make(
	{ main: import.meta.url, compatibility: { date: COMPATIBILITY_DATE }, dev: { port: 17_988 } },
	Effect.gen(function* () {
		const counters = yield* Counter
		const arm = (at: number) =>
			counters.schedule(new Fire({ counter: "counter" }), {
				at: DateTime.makeUnsafe(at),
				commandId: "alarm",
			})
		return {
			fetch: Effect.gen(function* () {
				const request = yield* HttpServerRequest.HttpServerRequest
				const path = new URL(request.url, "http://fixture.test").pathname
				switch (path) {
					case "/health":
						return HttpServerResponse.empty({ status: 200 })
					case "/invalid":
						return HttpServerResponse.jsonUnsafe({
							rejected: Exit.isFailure(yield* Effect.exit(arm(0))),
						})
					case "/cancel": {
						const outcome = yield* counters.unschedule("counter", "alarm").pipe(
							Effect.as("Cancelled"),
							Effect.catch((error) => Effect.succeed(error._tag)),
						)
						return HttpServerResponse.jsonUnsafe({ outcome })
					}
					case "/arm":
					case "/arm-deferred": {
						const delay = path === "/arm" ? 250 : 20_000
						const at = (yield* Clock.currentTimeMillis) + delay
						yield* arm(at)
						return HttpServerResponse.jsonUnsafe({ at }, { status: 202 })
					}
					case "/count":
						return HttpServerResponse.jsonUnsafe(yield* counters.get("counter"))
					default:
						return HttpServerResponse.empty({ status: 404 })
				}
			}),
		}
	}).pipe(Effect.provide(services)),
)
