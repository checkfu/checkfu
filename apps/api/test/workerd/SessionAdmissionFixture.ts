import * as Cloudflare from "@alchemy.run/cloudflare"
import { DeleteFile } from "@checkfu/domain/File/DeleteFile.command"
import { File } from "@checkfu/domain/File/File.aggregate"
import { FileId } from "@checkfu/domain/File/File.id"
import { AdmitMountedSessionDecision } from "@checkfu/domain/Session/AdmitMountedSession.decision"
import type { SessionId } from "@checkfu/domain/Session/Session.id"
import { FenceSessionAdmission } from "@checkfu/domain/Session/ArchiveSession.command"
import { Session } from "@checkfu/domain/Session/Session.aggregate"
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
		const admitMounted = yield* AdmitMountedSessionDecision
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
				const staleFile = request.headers["x-checkfu-fixture-stale-file"]
				if (staleFile !== undefined && request.method === "POST" && path === "/v1/sessions") {
					let sessionId: SessionId | undefined
					const intercepted = yield* buildApi.pipe(
						Effect.provideService(AdmitMountedSessionDecision, {
							...admitMounted,
							send: (command, options) => {
								sessionId = command.session_id
								const mount = command.resources.find(
									(resource) => resource.type === "file" && resource.file_id === staleFile,
								)
								if (mount?.type !== "file") {
									return Effect.die(new Error("The stale File did not reach admission"))
								}
								return files
									.send(new DeleteFile({ file_id: FileId.make(mount.file_id) }))
									.pipe(Effect.orDie, Effect.andThen(admitMounted.send(command, options)))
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
					})
				}
				return yield* api.fetch
			}),
		}
	}).pipe(Effect.provide(ApiWorkerLive)),
)
