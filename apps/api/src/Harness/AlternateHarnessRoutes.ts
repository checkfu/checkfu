import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Effect from "effect/Effect"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import { placedStub, placement } from "../Placement.ts"
import { NATIVE_RELAY_CONVERSATION_HEADER } from "../Workspace/MachineEgress.ts"
import { AlternateHarnessWorker, WORKSPACE_RELAY_CALLER } from "./AlternateHarness.ts"
import { DurableHarnessSession } from "./DurableHarnessSession.do.ts"

export const alternateHarnessRoutes = Effect.gen(function* () {
	const where = yield* placement
	const sessions = placedStub(yield* DurableHarnessSession, where)
	const ctx = yield* Cloudflare.WorkerExecutionContext
	return AlternateHarnessWorker.of({
		fetch: Effect.gen(function* () {
			const request = yield* HttpServerRequest.HttpServerRequest
			const { sandbox, caller } = yield* ctx.props
			if (typeof sandbox === "string") {
				return yield* Effect.orDie(sessions(sandbox).fetch(request))
			}
			if (caller === WORKSPACE_RELAY_CALLER) {
				const conversation = request.headers[NATIVE_RELAY_CONVERSATION_HEADER]
				if (typeof conversation === "string" && conversation !== "") {
					const web = yield* HttpServerRequest.toWeb(request)
					const headers = new Headers(web.headers)
					headers.delete(NATIVE_RELAY_CONVERSATION_HEADER)
					return yield* Effect.orDie(
						sessions(conversation).fetch(HttpServerRequest.fromWeb(new Request(web, { headers }))),
					)
				}
			}
			return HttpServerResponse.empty({ status: 404 })
		}),
		watchPreviews: (session) => sessions(session).watchPreviews(session),
		runTurn: (session, request) => Effect.orDie(sessions(session).runTurn(request)),
		recoverTurn: (session, operation, segment) =>
			Effect.orDie(sessions(session).recoverTurn(operation, segment)),
		abortTurn: (session, operation) => Effect.orDie(sessions(session).abortTurn(operation)),
		pauseUsage: (session, operation, pause, segment) =>
			Effect.orDie(sessions(session).pauseUsage(operation, pause, segment)),
		answerCall: (session, toolUseId, answer) =>
			Effect.orDie(sessions(session).answerCall(toolUseId, answer)),
		closeUnsubmittedTurn: (session, operation) =>
			Effect.orDie(sessions(session).closeUnsubmittedTurn(operation)),
		eraseConversation: (session) => Effect.orDie(sessions(session).eraseConversation()),
	})
})
