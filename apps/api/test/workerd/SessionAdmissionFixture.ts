import * as Stream from "effect/Stream"
import { makeSessionEventBusRemote } from "../../src/Session/SessionEventBus.ts"
import * as Cloudflare from "@alchemy.run/cloudflare"
import { SessionId } from "@checkfu/domain/Session"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import * as Hex from "effect/encoding/Hex"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Scope from "effect/Scope"
import { API_WORKER_PROPS, ApiWorkerLive } from "../../src/ApiWorker.ts"
import { makeApiHandler } from "../../src/Http/Router.ts"
import { SessionClient } from "../../src/Session/SessionClient.ts"
import { TenantClient } from "../../src/Tenant/TenantClient.ts"
import type { WorkerFixture } from "./WorkerFixture.ts"

export class SessionAdmissionTestWorker extends Cloudflare.Worker<
	SessionAdmissionTestWorker,
	WorkerFixture
>()("SessionAdmissionTestWorker") {}

const reservedId = SessionId.make("sess_never_admitted")

const countDeclaredResources = (rawBody: string): number => {
	try {
		const parsed = JSON.parse(rawBody) as { readonly resources?: ReadonlyArray<unknown> }
		return Array.isArray(parsed.resources) ? parsed.resources.length : 0
	} catch {
		return 0
	}
}

export default SessionAdmissionTestWorker.make(
	{
		...API_WORKER_PROPS,
		main: import.meta.url,
		dev: { port: 17_503 },
	},
	Effect.gen(function* () {
		const scope = Option.getOrUndefined(yield* Effect.serviceOption(Scope.Scope))
		if (scope === undefined) {
			return yield* Effect.die(
				new Error("SessionAdmissionTestWorker requires an owning instance Scope."),
			)
		}
		const services = yield* Layer.buildWithScope(ApiWorkerLive, scope)
		const runtime = yield* Cloudflare.Worker
		const buildApi = makeApiHandler.pipe(
			Scope.provide(scope),
			Effect.provideService(RuntimeContext, runtime),
		)
		const api = yield* buildApi.pipe(Effect.provide(services))
		const sessions = yield* SessionClient.pipe(Effect.provide(services))
		const tenants = yield* TenantClient.pipe(Effect.provide(services))
		const random = yield* SecureRandom.SecureRandom.pipe(Effect.provide(services))

		return {
			fetch: Effect.gen(function* () {
				const request = yield* HttpServerRequest.HttpServerRequest
				const path = new URL(request.url, "http://fixture.test").pathname
				if (request.method === "POST" && path.startsWith("/_fixture/replay/")) {
					const id = path.slice("/_fixture/replay/".length)
					const stub = sessions.forSession(id)
					const append = (seq: number) =>
						stub.appendEvent({
							eventId: "large_" + seq,
							turn: 1,
							type: "agent.message",
							payload: {
								type: "agent.message",
								content: [{ type: "text", text: "雪".repeat(32_000) }],
							},
						})
					const bus = makeSessionEventBusRemote(sessions)
					const cursor = (yield* append(1)).seq
					const slow = yield* Effect.orDie(bus.open(id))
					const live = yield* Effect.orDie(bus.open(id))
					// Publish the next row only after the healthy reader has consumed the previous one.
					yield* append(2)
					const drained = yield* live.stream.pipe(
						Stream.take(32),
						Stream.map((row) => row.seq),
						Stream.tap((seq) => (seq < cursor + 32 ? append(seq - cursor + 2) : Effect.void)),
						Stream.runCollect,
						Effect.timeout("20 seconds"),
						Effect.orDie,
					)
					const buffered = yield* slow.stream.pipe(
						Stream.map((row) => row.seq),
						Stream.runCollect,
						Effect.timeout("20 seconds"),
						Effect.orDie,
					)
					const afterSeq = buffered.at(-1) ?? cursor
					const resumed = yield* Effect.orDie(bus.open(id))
					const page = yield* stub.listEvents({ afterSeq, limit: 40 })
					yield* append(34)
					const tail = yield* resumed.stream.pipe(
						Stream.map((row) => row.seq),
						Stream.take(1),
						Stream.runCollect,
						Effect.timeout("20 seconds"),
						Effect.orDie,
					)
					return HttpServerResponse.jsonUnsafe({
						cursor,
						drained,
						buffered,
						resumed: [...page.data.map((row) => row.seq), ...tail],
					})
				}
				if (request.method === "POST" && path === "/_fixture/fence") {
					const claim = yield* sessions.forSession(reservedId).claimIdempotency({
						key_hash: "fixture:fence",
						fingerprint: "fenced",
						result_json: "{}",
					})
					return HttpServerResponse.jsonUnsafe({
						id: reservedId,
						events: claim.status === "claimed" ? ["session.admission_fenced"] : [],
					})
				}
				const staleOwner = request.headers["x-checkfu-fixture-stale-owner"]
				if (staleOwner !== undefined && request.method === "POST" && path === "/v1/sessions") {
					const rawBody = yield* request.text
					const declaredResources = countDeclaredResources(rawBody)
					let sessionId: string | undefined
					let retired = false
					const interceptedTenants: typeof tenants = {
						...tenants,
						forTenant: (tenantId) => {
							const stub = tenants.forTenant(tenantId)
							return {
								...stub,
								keepFile: (id) =>
									id === staleOwner && !retired
										? Effect.gen(function* () {
												retired = true
												yield* stub.deleteFile(id)
												return yield* stub.keepFile(id)
											})
										: stub.keepFile(id),
								getArtifactV2: (id) =>
									id === staleOwner && !retired
										? Effect.gen(function* () {
												retired = true
												yield* stub.deleteArtifactV2(id)
												return yield* stub.getArtifactV2(id)
											})
										: stub.getArtifactV2(id),
								getMemoryStoreV2: (id) =>
									id === staleOwner && !retired
										? Effect.gen(function* () {
												retired = true
												yield* stub.archiveMemoryStoreV2({ id })
												return yield* stub.getMemoryStoreV2(id)
											})
										: stub.getMemoryStoreV2(id),
							}
						},
					}
					const interceptedRandom: typeof random = {
						...random,
						randomBytes: (length) =>
							Effect.tap(random.randomBytes(length), (bytes) =>
								Effect.sync(() => {
									if (sessionId === undefined && length === 12) {
										sessionId = `sess_${Hex.encode(bytes)}`
									}
								}),
							),
					}
					const intercepted = yield* buildApi.pipe(
						Effect.provideService(TenantClient, interceptedTenants),
						Effect.provideService(SecureRandom.SecureRandom, interceptedRandom),
						Effect.provide(services),
					)
					const replayRequest = HttpServerRequest.fromWeb(
						new Request(new URL(request.url, "http://fixture.test"), {
							method: request.method,
							headers: new Headers(request.headers),
							body: rawBody,
						}),
					)
					const response = yield* intercepted.fetch.pipe(
						Effect.provideService(HttpServerRequest.HttpServerRequest, replayRequest),
					)
					if (!retired || sessionId === undefined) {
						return response
					}
					const snapshot = yield* sessions.forSession(sessionId).getSnapshot()
					const stateTag =
						snapshot === null || snapshot.meta.tenantId === "" ? "Uninitialized" : "Initialized"
					return HttpServerResponse.setHeaders(response, {
						"x-checkfu-fixture-session": sessionId,
						"x-checkfu-fixture-session-state": stateTag,
						"x-checkfu-fixture-mount-count": String(declaredResources),
					})
				}
				return yield* api.fetch
			}).pipe(Effect.orDie),
		}
	}),
)
