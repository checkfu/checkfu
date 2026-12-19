import type { Message } from "@earendil-works/pi-ai"
import type * as Effect from "effect/Effect"
import type * as Stream from "effect/Stream"
import type { ModelUsage, ToolEvent } from "../Protocol/SessionFields.ts"
import type {
	ContextChange,
	ContextChangeResult,
	ConversationCut,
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
	readonly pauseUsage: (
		operationId: string,
		pause: string,
		segment?: number,
	) => Effect.Effect<ModelUsage>
	/** The tool calls of turn `operationId` that have ended, not counting those an earlier segment already reported. */
	readonly toolEvents: (
		operationId: string,
		segment?: number,
	) => Effect.Effect<ReadonlyArray<ToolEvent>>
	readonly answerCall: (
		toolUseId: string,
		answer: typeof HarnessActionAnswer.Type,
	) => Effect.Effect<"delivered" | "gone", HarnessAnswerRefused>
	readonly abortTurn: (operationId: string) => Effect.Effect<boolean>
	/** Steers the running turn `operationId` with `text`; `idle` when it is not running, so nothing was admitted. */
	readonly steerTurn: (
		operationId: string,
		steerOperationId: string,
		text: string,
	) => Effect.Effect<"steered" | "idle">
	readonly watchPreviews: (conversation: string) => Stream.Stream<PreviewPacket>
	/** The model's context as of `cut`; `null` when this conversation cannot tell it. */
	readonly exportContext: (cut: ConversationCut) => Effect.Effect<ReadonlyArray<Message> | null>
	/** Starts this conversation from `messages`, the context another one had through `turn`. */
	readonly importContext: (turn: number, messages: ReadonlyArray<Message>) => Effect.Effect<void>
	/** Summarizes the older context, waiting until the summary is placed, or starts it over. */
	readonly changeContext: (change: ContextChange) => Effect.Effect<ContextChangeResult>
}
