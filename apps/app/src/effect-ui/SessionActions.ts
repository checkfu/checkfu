import { Command, UiSchema } from "@effect/ui"
import { Effect, Schema } from "effect"
import {
	ApiError,
	errorMessage,
	isAcceptedReceipt,
	isSignedOut,
	newIdempotencyKey,
} from "../api.ts"
import { sessionDetails } from "../session-details-api.ts"
import { answerFailure, sendFailure } from "../session-errors.ts"
import { allowEvent, customResultEvent, denyEvent } from "../tool-calls.ts"
import { ReadSession, SessionKey } from "./SessionData.ts"
import { SessionsChanged } from "./SessionCache.ts"

export const Submission = Schema.Struct({ body: Schema.String, key: Schema.String })
export type Submission = typeof Submission.Type

export function submission(previous: Submission | null, body: string): Submission {
	return previous?.body === body ? previous : { body, key: newIdempotencyKey() }
}

export const AnswerKind = Schema.Literals(["allow", "deny", "result"])
export type AnswerKind = typeof AnswerKind.Type

export const answerEvent = (id: string, kind: AnswerKind, value: string, failed: boolean) => {
	switch (kind) {
		case "allow":
			return allowEvent(id)
		case "deny":
			return denyEvent(id, value)
		case "result":
			return customResultEvent(id, value, failed)
	}
}

export const SessionWrite = UiSchema.TaggedEnum({
	Send: { text: Schema.String, key: Schema.String },
	Interrupt: { key: Schema.String },
	Archive: {},
	Answer: {
		id: Schema.String,
		kind: AnswerKind,
		value: Schema.String,
		failed: Schema.Boolean,
		key: Schema.String,
	},
})
type SessionWrite = typeof SessionWrite.Type

const WriteOutcome = UiSchema.TaggedEnum({
	Saved: {},
	Accepted: {},
	Refused: { error: Schema.String, signedOut: Schema.Boolean, settled: Schema.Boolean },
})
export const WriteReceipt = Schema.Struct({ action: SessionWrite, outcome: WriteOutcome })

const applyWrite = async (sessionId: string, action: SessionWrite): Promise<void> => {
	switch (action._tag) {
		case "Send":
			await sessionDetails.send(
				sessionId,
				{
					events: [{ type: "user.message", content: [{ type: "text", text: action.text }] }],
				},
				action.key,
			)
			break
		case "Interrupt":
			await sessionDetails.send(sessionId, { events: [{ type: "user.interrupt" }] }, action.key)
			break
		case "Answer":
			await sessionDetails.send(
				sessionId,
				{
					events: [answerEvent(action.id, action.kind, action.value, action.failed)],
				},
				action.key,
			)
			break
		case "Archive":
			await sessionDetails.archive(sessionId)
			break
	}
}

export class WriteSession extends Command.Service<WriteSession>()("dashboard/WriteSession", {
	args: { ...SessionKey, action: SessionWrite },
	success: WriteReceipt,
	mode: "concurrent",
	invalidates: ({ sessionId }) => [ReadSession.entry({ sessionId }), SessionsChanged],
}) {
	static readonly layer = this.toLayer(({ sessionId, action }) =>
		Effect.promise(async () => {
			try {
				await applyWrite(sessionId, action)
				return { action, outcome: WriteOutcome.Saved() }
			} catch (error) {
				if (action._tag === "Archive" && isAcceptedReceipt(error)) {
					return { action, outcome: WriteOutcome.Accepted() }
				}
				const problem =
					action._tag === "Answer"
						? answerFailure(error)
						: action._tag === "Send"
							? sendFailure(error)
							: error
				return {
					action,
					outcome: WriteOutcome.Refused({
						error: errorMessage(problem),
						signedOut: isSignedOut(error),
						settled: action._tag === "Answer" && error instanceof ApiError && error.status === 409,
					}),
				}
			}
		}),
	)
}
