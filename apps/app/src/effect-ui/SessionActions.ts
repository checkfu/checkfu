import { Command, UiSchema } from "effect/ui"
import { Effect, Schema } from "effect"
import { CONNECTION_LOST } from "../dashboard-fetch.ts"
import { ReadSession, SessionKey } from "./SessionData.ts"
import { SessionImageDraft } from "./SessionImages.ts"
import { SessionsChanged } from "./SessionCache.ts"

export const Submission = Schema.Struct({ body: Schema.String, key: Schema.String })
export type Submission = typeof Submission.Type

export function submission(previous: Submission | null, body: string, key: string): Submission {
	return previous?.body === body ? previous : { body, key }
}

export const AnswerKind = Schema.Literals(["allow", "deny", "result", "answer"])
export type AnswerKind = typeof AnswerKind.Type

/** The parts of a drafted answer that one edit changes. `fields` holds only the fields it changes. */
export const AnswerEdit = Schema.Struct({
	fields: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
	draft: Schema.optionalKey(Schema.String),
	failed: Schema.optionalKey(Schema.Boolean),
	selection: Schema.optionalKey(Schema.Array(Schema.String)),
})
export type AnswerEdit = typeof AnswerEdit.Type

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
							error: navigator.onLine
								? "Could not load Session actions. Retry the request."
								: CONNECTION_LOST,
							signedOut: false,
							settled: false,
						})
					: yield* Effect.promise(() => actions.writeSession(sessionId, action))
			return { action, outcome }
		}),
	)
}
