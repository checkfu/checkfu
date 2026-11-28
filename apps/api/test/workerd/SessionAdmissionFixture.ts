import * as Cloudflare from "@alchemy.run/cloudflare"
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
		const api = yield* makeApiHandler.pipe(Effect.provideService(RuntimeContext, runtime))
		const sessions = yield* Session
		return {
			fetch: Effect.gen(function* () {
				const request = yield* HttpServerRequest.HttpServerRequest
				if (
					request.method === "POST" &&
					new URL(request.url, "http://fixture.test").pathname === "/_fixture/fence"
				) {
					const fenced = yield* sessions.send(
						new FenceSessionAdmission({ session_id: reserved.id }),
					)
					return HttpServerResponse.jsonUnsafe({
						id: reserved.id,
						events: fenced.events.map((event) => event._tag),
					})
				}
				return yield* api.fetch
			}),
		}
	}).pipe(Effect.provide(ApiWorkerLive)),
)
