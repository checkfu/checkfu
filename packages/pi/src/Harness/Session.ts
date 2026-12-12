import type * as Effect from "effect/Effect"
import type * as Stream from "effect/Stream"
import type { ModelUsage } from "../Protocol/SessionFields.ts"
import type {
	HarnessActionAnswer,
	HarnessAnswerRefused,
	HarnessRecoveredTurn,
	HarnessTurnOutcome,
	HarnessTurnRequest,
} from "./TurnContract.ts"
import type { PreviewPacket } from "../Protocol/PreviewEvents.ts"

export interface HarnessSession {
	readonly runTurn: (request: HarnessTurnRequest) => Effect.Effect<HarnessTurnOutcome>
	readonly recoverTurn: (
		operationId: string,
		segment?: number,
	) => Effect.Effect<typeof HarnessRecoveredTurn.Type>
	readonly closeUnsubmittedTurn: (operationId: string) => Effect.Effect<boolean>
	readonly pauseUsage: (
		operationId: string,
		pause: string,
		segment?: number,
	) => Effect.Effect<ModelUsage>
	readonly answerCall: (
		toolUseId: string,
		answer: typeof HarnessActionAnswer.Type,
	) => Effect.Effect<"delivered" | "gone", HarnessAnswerRefused>
	readonly abortTurn: (operationId: string) => Effect.Effect<boolean>
	readonly watchPreviews: (conversation: string) => Stream.Stream<PreviewPacket>
}
