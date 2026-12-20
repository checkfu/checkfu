import { Command, UiSchema } from "effect/ui"
import { Effect, Schema } from "effect"
import { newIdempotencyKey } from "../api.ts"
import { allowEvent, answerQuestionEvent, customResultEvent, denyEvent } from "../tool-calls.ts"
import { ReadSession, SessionKey } from "./SessionData.ts"
import { SessionImageDraft } from "./SessionImages.ts"
import { SessionsChanged } from "./SessionCache.ts"

export const Submission = Schema.Struct({ body: Schema.String, key: Schema.String })
export type Submission = typeof Submission.Type

export function submission(previous: Submission | null, body: string): Submission {
	return previous?.body === body ? previous : { body, key: newIdempotencyKey() }
}

export const AnswerKind = Schema.Literals([
	"allow",
	"deny",
	"result",
	"answer",
	"accept",
	"decline",
])
export type AnswerKind = typeof AnswerKind.Type

export const answerEvent = (
	id: string,
	kind: AnswerKind,
	value: string,
	failed: boolean,
	selection: ReadonlyArray<string>,
) => {
	switch (kind) {
		case "allow":
			return allowEvent(id)
		case "deny":
			return denyEvent(id, value)
		case "accept":
		case "decline":
			return customResultEvent(id, value, false)
		case "result":
			return customResultEvent(id, value, failed)
		case "answer":
			return answerQuestionEvent(id, selection, value)
	}
}

export const SessionWrite = UiSchema.TaggedEnum({
	Send: { text: Schema.String, images: Schema.Array(SessionImageDraft), key: Schema.String },
	Interrupt: { key: Schema.String },
	Archive: {},
	Rename: { title: Schema.NullOr(Schema.String) },
	Answer: {
		id: Schema.String,
		kind: AnswerKind,
		value: Schema.String,
		failed: Schema.Boolean,
		selection: Schema.Array(Schema.String),
		key: Schema.String,
	},
})
export type SessionWrite = typeof SessionWrite.Type

export const WriteOutcome = UiSchema.TaggedEnum({
	Saved: {},
	Refused: { error: Schema.String, signedOut: Schema.Boolean, settled: Schema.Boolean },
})
export const WriteReceipt = Schema.Struct({ action: SessionWrite, outcome: WriteOutcome })

export class WriteSession extends Command.Service<WriteSession>()("dashboard/WriteSession", {
	args: { ...SessionKey, action: SessionWrite },
	success: WriteReceipt,
	mode: "concurrent",
	invalidates: ({ sessionId }) => [ReadSession.entry({ sessionId }), SessionsChanged],
}) {
	static readonly layer = this.toLayer(({ sessionId, action }) =>
		Effect.gen(function* () {
			const actions = yield* Effect.promise(() => import("./SessionWrite.ts").catch(() => null))
			const outcome =
				actions === null
					? WriteOutcome.Refused({
							error: "Could not load Session actions. Retry the request.",
							signedOut: false,
							settled: false,
						})
					: yield* Effect.promise(() => actions.writeSession(sessionId, action))
			return { action, outcome }
		}),
	)
}
