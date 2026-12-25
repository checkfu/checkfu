import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import { COMPATIBILITY_DATE } from "../../src/Compatibility.ts"
import { placedStub } from "../../src/Placement.ts"
import type { WorkerFixture } from "./WorkerFixture.ts"

const RETIRE_COUNTER = "CHECKFU_TEST_RETIRE_COUNTER"
const retiredCounterClass = "RetiringCounter"

const counter = Effect.map(Cloudflare.DurableObjectState, ({ raw }) =>
	Effect.succeed({
		increment: () =>
			Effect.sync(() => {
				const next = (raw.storage.kv.get<number>("counter") ?? 0) + 1
				raw.storage.kv.put("counter", next)
				return next
			}),
		read: () => Effect.sync(() => raw.storage.kv.get<number>("counter") ?? 0),
	}),
)

class CurrentCounter extends Cloudflare.DurableObject<CurrentCounter>()(
	"CurrentCounter",
	counter,
) {}
class RetiringCounter extends Cloudflare.DurableObject<RetiringCounter>()(
	retiredCounterClass,
	counter,
) {}

export class WorkerRetirementFixture extends Cloudflare.Worker<
	WorkerRetirementFixture,
	WorkerFixture
>()("WorkerRetirementFixture") {}

export default WorkerRetirementFixture.make(
	{
		main: import.meta.url,
		compatibility: { date: COMPATIBILITY_DATE },
		dev: { port: 17_987 },
	},
	Effect.gen(function* () {
		const current = yield* CurrentCounter
		const environment = yield* Effect.serviceOption(Cloudflare.Workers.WorkerEnvironment)
		const runtime = globalThis.__ALCHEMY_RUNTIME__
		const hasRetiringBinding =
			Option.isSome(environment) && retiredCounterClass in environment.value
		const retiring = !runtime || hasRetiringBinding ? yield* RetiringCounter : undefined

		if (!runtime && (yield* Config.Boolean(RETIRE_COUNTER).pipe(Config.withDefault(true)))) {
			const worker = yield* Cloudflare.Worker
			yield* worker.bind`${"counter-retirement"}`({
				retiringClasses: [
					{ group: "Counter", className: retiredCounterClass, binding: retiredCounterClass },
				],
			})
		}

		return {
			fetch: Effect.gen(function* () {
				const request = yield* HttpServerRequest.HttpServerRequest
				const path = new URL(request.url, "http://fixture.test").pathname
				if (path === "/health") {
					return HttpServerResponse.empty({ status: 200 })
				}
				const namespace = path === "/legacy" ? retiring : current
				if (namespace === undefined) {
					return HttpServerResponse.empty({ status: 404 })
				}
				const actor = placedStub(namespace, {})("counter")
				const value = request.method === "POST" ? yield* actor.increment() : yield* actor.read()
				return HttpServerResponse.jsonUnsafe({ value })
			}),
		}
	}),
)
