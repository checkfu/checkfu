import * as Cloudflare from "@alchemy.run/cloudflare"
import { MemoryId, MemoryStoreId } from "@checkfu/domain/Memory"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import { COMPATIBILITY_DATE } from "../../src/Compatibility.ts"
import { PlacedObjectHost } from "../../src/PlacedDurableObjects.ts"
import { TenantDOLive } from "../../src/Tenant/Tenant.do.ts"
import { TenantClient, TenantClientLocalLive } from "../../src/Tenant/TenantClient.ts"
import type { WorkerFixture } from "./WorkerFixture.ts"

export class MemoryIndexSizeWorker extends Cloudflare.Worker<
	MemoryIndexSizeWorker,
	WorkerFixture
>()("MemoryIndexSizeWorker") {}

const workspaceId = "default"
const distinctStore = MemoryStoreId.make("memstore_distinct")
const repeatedStore = MemoryStoreId.make("memstore_repeated")
const MAX_MEMORIES = 500
const utf8 = new TextEncoder()

const sha256Hex = async (text: string) => {
	const digest = await crypto.subtle.digest("SHA-256", utf8.encode(text))
	return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("")
}

const tenantLayer = TenantClientLocalLive.pipe(
	Layer.provide(TenantDOLive.pipe(Layer.provide(PlacedObjectHost))),
)

export default MemoryIndexSizeWorker.make(
	{
		main: import.meta.url,
		compatibility: { date: COMPATIBILITY_DATE },
		dev: { port: 17_504 },
	},
	Effect.gen(function* () {
		const tenants = yield* TenantClient
		const tenant = tenants.forTenant(workspaceId)

		const ensureStore = (storeId: MemoryStoreId, name: string) =>
			Effect.gen(function* () {
				const existing = yield* tenant.getMemoryStoreV2(storeId)
				if (existing === null) {
					yield* tenant.createMemoryStoreV2({
						id: storeId,
						workspace_id: workspaceId,
						name,
						description: "",
						metadata_json: "{}",
					})
				}
			})

		const writeNote = (storeId: MemoryStoreId, path: string, content: string) =>
			Effect.gen(function* () {
				const contentSha = yield* Effect.promise(() => sha256Hex(content))
				return yield* tenant.writeMemoryV2({
					id: MemoryId.make(`mem_${storeId}_${path.replaceAll(/[^a-zA-Z0-9]/gu, "_")}`),
					workspace_id: workspaceId,
					memory_store_id: storeId,
					path,
					content,
					content_sha256: contentSha,
					content_size_bytes: utf8.encode(content).byteLength,
					precondition: { type: "none" },
					max_memories: MAX_MEMORIES,
				})
			})

		const footprint = (storeId: MemoryStoreId) =>
			Effect.gen(function* () {
				const page = yield* tenant.pageMemoryIndex({
					memory_store_id: storeId,
					path_prefix: "",
					direct_children_only: false,
					after_path: "",
					limit: MAX_MEMORIES,
				})
				const bytes = page.data.reduce((sum, item) => sum + item.content_size_bytes, 0)
				return {
					entries: page.data.length,
					paths: page.data.map(({ path }) => path),
					contentBytes: bytes,
				}
			})

		const churn = (storeId: MemoryStoreId, distinctPaths: boolean, rounds: number) =>
			Effect.gen(function* () {
				yield* ensureStore(storeId, distinctPaths ? "Distinct" : "Repeated")
				const results = []
				for (let round = 1; round <= rounds; round++) {
					const path = distinctPaths ? `/note-${round}.md` : "/note-1.md"
					yield* writeNote(storeId, path, `Round ${round} content.`)
					yield* tenant.deleteMemoryV2({ memory_store_id: storeId, path })
					results.push(yield* footprint(storeId))
				}
				return results
			})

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
					case "/populate": {
						const distinct = yield* churn(distinctStore, true, 4)
						const repeated = yield* churn(repeatedStore, false, 4)
						return HttpServerResponse.jsonUnsafe({
							distinct: [distinct[0], distinct[3]],
							repeated: [repeated[0], repeated[3]],
						})
					}
					case "/inspect":
						return HttpServerResponse.jsonUnsafe(yield* footprint(distinctStore))
					case "/recreate": {
						yield* writeNote(distinctStore, "/note-1.md", "Recreated after restart.")
						const current = yield* footprint(distinctStore)
						return HttpServerResponse.jsonUnsafe({
							entries: current.paths,
							footprint: current,
						})
					}
					default:
						return HttpServerResponse.empty({ status: 404 })
				}
			}).pipe(Effect.orDie),
		}
	}).pipe(Effect.provide(tenantLayer)),
)
