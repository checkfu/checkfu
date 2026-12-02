import * as Cloudflare from "@alchemy.run/cloudflare"
import { MemoryStoreId } from "@checkfu/domain/Memory/MemoryStore.id"
import { Memories } from "@checkfu/domain/Memories.model"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import {
	indexWrite,
	memoryIndexFootprint,
	memoryIndexSample,
	replayMemoryCreate,
} from "../../../../packages/domain/test/helpers/MemoryIndexFootprint.ts"
import { COMPATIBILITY_DATE } from "../../src/Compatibility.ts"
import { PlacedDurableObjects } from "../../src/PlacedDurableObjects.ts"

export class MemoryIndexSizeWorker extends Cloudflare.Worker<
	MemoryIndexSizeWorker,
	Record<never, never>
>()("MemoryIndexSizeWorker") {}

const distinct = MemoryStoreId.make("memstore_distinct")
const repeated = MemoryStoreId.make("memstore_repeated")
const samples = [1, 4]

export default MemoryIndexSizeWorker.make(
	{
		main: import.meta.url,
		compatibility: { date: COMPATIBILITY_DATE, flags: ["nodejs_compat"] },
		dev: { port: 17_504 },
	},
	Effect.gen(function* () {
		const context = yield* Effect.context<
			| Effect.Services<ReturnType<typeof memoryIndexSample>>
			| Effect.Services<ReturnType<typeof replayMemoryCreate>>
		>()
		return {
			fetch: Effect.gen(function* () {
				const request = yield* HttpServerRequest.HttpServerRequest
				const path = new URL(request.url, "http://fixture.test").pathname
				if (request.method === "GET" && path === "/health") {
					return HttpServerResponse.empty({ status: 200 })
				}
				if (request.method !== "POST") {
					return HttpServerResponse.empty({ status: 405 })
				}
				switch (path) {
					case "/populate":
						return HttpServerResponse.jsonUnsafe({
							distinct: yield* memoryIndexSample(distinct, true, samples),
							repeated: yield* memoryIndexSample(repeated, false, samples),
						})
					case "/inspect":
						return HttpServerResponse.jsonUnsafe(yield* memoryIndexFootprint(distinct))
					case "/replay":
						return HttpServerResponse.jsonUnsafe(yield* replayMemoryCreate(distinct, 1))
					case "/recreate": {
						const state = yield* indexWrite(distinct, 1, 8)
						return HttpServerResponse.jsonUnsafe({
							entries: state?.entries.map(({ path }) => path),
							footprint: yield* memoryIndexFootprint(distinct),
						})
					}
					default:
						return HttpServerResponse.empty({ status: 404 })
				}
			}).pipe(Effect.provide(context), Effect.orDie),
		}
	}).pipe(Effect.provide(Memories.layer(Layer.empty).pipe(Layer.provide(PlacedDurableObjects)))),
)
