import * as Cloudflare from "@alchemy.run/cloudflare"
import { ObjectHost } from "alchemy/Workers/ObjectHost"
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import { COMPATIBILITY_DATE } from "../../src/Compatibility.ts"
import { PlacedObjectHost } from "../../src/PlacedDurableObjects.ts"
import { callPlacedObject } from "../../src/Placement.ts"
import type { WorkerFixture } from "./WorkerFixture.ts"

export class PlacementFixture extends Cloudflare.Worker<PlacementFixture, WorkerFixture>()(
	"PlacementFixture",
) {}

export default PlacementFixture.make(
	{
		main: import.meta.url,
		compatibility: { date: COMPATIBILITY_DATE, flags: ["global_fetch_strictly_public"] },
		dev: { port: 17_989 },
	},
	Effect.gen(function* () {
		const host = yield* ObjectHost
		const objects = yield* host.declare(
			"PlacementObjects",
			Effect.succeed({ hello: () => Effect.succeed("hello") }),
		)
		return {
			fetch: Effect.gen(function* () {
				const request = yield* HttpServerRequest.HttpServerRequest
				const method = new URL(request.url, "http://fixture.test").pathname.slice(1)
				const exit = yield* Effect.exit(callPlacedObject<string>(objects, "object", method))
				return HttpServerResponse.jsonUnsafe(
					Exit.isSuccess(exit) ? { value: exit.value } : { defect: Cause.squash(exit.cause) },
				)
			}),
		}
	}).pipe(Effect.provide(PlacedObjectHost)),
)
