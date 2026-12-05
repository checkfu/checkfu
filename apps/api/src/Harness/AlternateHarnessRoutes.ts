import * as Effect from "effect/Effect"
import { placedStub, placement } from "../Placement.ts"
import { sandboxEgress } from "../Sandbox/CloudflareSandboxes.do.ts"
import { AlternateHarnessWorker } from "./AlternateHarness.ts"
import { DurableHarnessSession } from "./DurableHarnessSession.do.ts"

/** Route private RPCs to the same placed Session object on either Checkfu deployment. */
export const alternateHarnessRoutes = Effect.gen(function* () {
	const where = yield* placement
	const sessions = placedStub(yield* DurableHarnessSession, where)
	return AlternateHarnessWorker.of({
		fetch: yield* sandboxEgress((session, request) =>
			Effect.orDie(sessions(session).fetch(request)),
		),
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
