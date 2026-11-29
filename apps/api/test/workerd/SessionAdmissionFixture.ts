import * as Cloudflare from "@alchemy.run/cloudflare"
import { Artifact } from "@checkfu/domain/Artifact/Artifact.aggregate"
import { ArtifactId } from "@checkfu/domain/Artifact/Artifact.id"
import { DeleteArtifact } from "@checkfu/domain/Artifact/DeleteArtifact.command"
import { DeleteFile } from "@checkfu/domain/File/DeleteFile.command"
import { File } from "@checkfu/domain/File/File.aggregate"
import { FileId } from "@checkfu/domain/File/File.id"
import { ArchiveMemoryStore } from "@checkfu/domain/Memory/ArchiveMemoryStore.command"
import { MemoryStore } from "@checkfu/domain/Memory/MemoryStore.aggregate"
import { MemoryStoreId } from "@checkfu/domain/Memory/MemoryStore.id"
import { AdmitMountedSessionDecision } from "@checkfu/domain/Session/AdmitMountedSession.decision"
import type { SessionId } from "@checkfu/domain/Session/Session.id"
import { FenceSessionAdmission } from "@checkfu/domain/Session/ArchiveSession.command"
import { Session } from "@checkfu/domain/Session/Session.aggregate"
import type { SessionMount } from "@checkfu/sdk/Schemas"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Effect from "effect/Effect"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import { API_WORKER_PROPS, ApiWorkerLive } from "../../src/ApiWorker.ts"
import { makeApiHandler } from "../../src/Http/Router.ts"

export class SessionAdmissionTestWorker extends Cloudflare.Worker<
	SessionAdmissionTestWorker,
	Record<never, never>
>()("SessionAdmissionTestWorker") {}

const reserved = Session.ref("sess_never_admitted")

export default SessionAdmissionTestWorker.make(
	{
		...API_WORKER_PROPS,
		main: import.meta.url,
		dev: { port: 17_503 },
	},
	Effect.gen(function* () {
		const runtime = yield* Cloudflare.Worker
		const buildApi = makeApiHandler.pipe(Effect.provideService(RuntimeContext, runtime))
		const apiContext = yield* Effect.context<Effect.Services<typeof buildApi>>()
		const api = yield* buildApi
		const sessions = yield* Session
		const files = yield* File
		const artifacts = yield* Artifact
		const memoryStores = yield* MemoryStore
		const admitMounted = yield* AdmitMountedSessionDecision
		const retire = (mount: SessionMount | undefined): Effect.Effect<void> => {
			switch (mount?.type) {
				case "file":
					return files
						.send(new DeleteFile({ file_id: FileId.make(mount.file_id) }))
						.pipe(Effect.orDie, Effect.asVoid)
				case "artifact":
				case "skill":
					return artifacts
						.send(new DeleteArtifact({ artifact_id: ArtifactId.make(mount.artifact_id) }))
						.pipe(Effect.orDie, Effect.asVoid)
				case "memory_store":
					return memoryStores
						.send(
							new ArchiveMemoryStore({
								memory_store_id: MemoryStoreId.make(mount.memory_store_id),
							}),
						)
						.pipe(Effect.orDie, Effect.asVoid)
				default:
					return Effect.die(new Error("The stale resource did not reach admission"))
			}
		}
		return {
			fetch: Effect.gen(function* () {
				const request = yield* HttpServerRequest.HttpServerRequest
				const path = new URL(request.url, "http://fixture.test").pathname
				if (request.method === "POST" && path === "/_fixture/fence") {
					const fenced = yield* sessions.send(
						new FenceSessionAdmission({ session_id: reserved.id }),
					)
					return HttpServerResponse.jsonUnsafe({
						id: reserved.id,
						events: fenced.events.map((event) => event._tag),
					})
				}
				const staleOwner = request.headers["x-checkfu-fixture-stale-owner"]
				if (staleOwner !== undefined && request.method === "POST" && path === "/v1/sessions") {
					let sessionId: SessionId | undefined
					let mountCount = 0
					const intercepted = yield* buildApi.pipe(
						Effect.provideService(AdmitMountedSessionDecision, {
							...admitMounted,
							send: (command, options) => {
								sessionId = command.session_id
								mountCount = command.resources.length
								const mount = command.resources.find((resource) => {
									switch (resource.type) {
										case "file":
											return resource.file_id === staleOwner
										case "artifact":
										case "skill":
											return resource.artifact_id === staleOwner
										case "memory_store":
											return resource.memory_store_id === staleOwner
										default:
											return false
									}
								})
								return retire(mount).pipe(Effect.andThen(admitMounted.send(command, options)))
							},
						}),
						Effect.provide(apiContext),
					)
					const response = yield* intercepted.fetch
					if (sessionId === undefined) {
						return response
					}
					const state = yield* sessions.get(sessionId)
					return HttpServerResponse.setHeaders(response, {
						"x-checkfu-fixture-session": sessionId,
						"x-checkfu-fixture-session-state": state._tag,
						"x-checkfu-fixture-mount-count": String(mountCount),
					})
				}
				return yield* api.fetch
			}),
		}
	}).pipe(Effect.provide(ApiWorkerLive)),
)
