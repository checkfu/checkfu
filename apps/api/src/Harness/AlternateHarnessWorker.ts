import * as Effect from "effect/Effect"
import { COMPATIBILITY_DATE } from "../Compatibility.ts"
import { placedStub, placement } from "../Placement.ts"
import { TURN_CODE_UPDATE_STRATEGY } from "../Pi/PiHarness.ts"
import { piHarnessAiBindingProps } from "../Pi/PiModels.ts"
import { sandboxEgress } from "../Sandbox/CloudflareSandboxes.do.ts"
import { alternateCustomHarnessEnv } from "./CustomHarnessDeployment.ts"
import { AlternateHarnessWorker } from "./AlternateHarness.ts"
import { DurableHarnessSession, DurableHarnessSessionLive } from "./DurableHarnessSession.do.ts"

export default AlternateHarnessWorker.make(
	Effect.gen(function* () {
		const ai = yield* piHarnessAiBindingProps
		return {
			source: {
				provider: "@checkfu/api/Harness/DeepSeek/WorkerdBuild",
				devMode: "bundle",
			},
			workersDev: false,
			compatibility: { date: COMPATIBILITY_DATE, flags: ["global_fetch_strictly_public"] },
			observability: { enabled: true, logs: { enabled: true, invocationLogs: false } },
			codeUpdateStrategy: TURN_CODE_UPDATE_STRATEGY,
			env: { ...(yield* alternateCustomHarnessEnv), ...ai.env },
		}
	}),
	Effect.gen(function* () {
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
		})
	}).pipe(Effect.provide(DurableHarnessSessionLive)),
)
