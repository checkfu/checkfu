import type { JsonSessionEvent } from "@checkfu/sdk/client"
import { emptySessionFold, foldSessionEvents, outstandingCalls } from "@checkfu/sdk/SessionFold"
import type { SessionFold, ToolCall } from "@checkfu/sdk/SessionFold"
import { Option, Schema } from "effect"
import { asksForInput } from "./mcp-elicitation.ts"

export { TOOL_REJECTIONS } from "@checkfu/sdk/SessionFold"
export type { ToolCall, ToolCallStatus } from "@checkfu/sdk/SessionFold"

export type ToolCalls = SessionFold

export const toolCallsOf = (events: ReadonlyArray<JsonSessionEvent>): ToolCalls =>
	foldSessionEvents(emptySessionFold(), events)

export interface SessionCalls {
	readonly fold: ToolCalls
	readonly waiting: ReadonlySet<string>
	readonly unseen: ReadonlyArray<string>
}

export const sessionCallsOf = (events: ReadonlyArray<JsonSessionEvent>): SessionCalls => {
	const fold = toolCallsOf(events)
	const waiting = outstandingCalls(fold)
	return { fold, waiting, unseen: [...waiting].filter((id) => !fold.calls.has(id)) }
}

export interface LoadedHistory {
	readonly events: ReadonlyArray<JsonSessionEvent>
	readonly more: boolean
	readonly failure?: Error | undefined
}

export const loadUntilWaitingCallsSeen = async (
	loadOlder: () => Promise<LoadedHistory>,
	continues: () => boolean = () => true,
): Promise<null> => {
	while (continues()) {
		const loaded = await loadOlder()
		if (!continues()) {
			return null
		}
		if (loaded.failure !== undefined) {
			throw loaded.failure
		}
		if (!loaded.more || sessionCallsOf(loaded.events).unseen.length === 0) {
			return null
		}
	}
	return null
}

export const allowEvent = (id: string) => ({
	type: "user.tool_confirmation" as const,
	tool_use_id: id,
	result: "allow" as const,
})

export const denyEvent = (id: string, message: string) => ({
	type: "user.tool_confirmation" as const,
	tool_use_id: id,
	result: "deny" as const,
	...(message.trim() === "" ? {} : { deny_message: message.trim() }),
})

export const customResultEvent = (id: string, result: string, isError: boolean) => ({
	type: "user.custom_tool_result" as const,
	custom_tool_use_id: id,
	content: [{ type: "text" as const, text: result }],
	...(isError ? { is_error: true } : {}),
})

const AskUserQuestion = Schema.Struct({
	question: Schema.String,
	options: Schema.optionalKey(
		Schema.Array(Schema.Struct({ label: Schema.String, value: Schema.String })),
	),
	multi_select: Schema.optionalKey(Schema.Boolean),
	allow_text: Schema.optionalKey(Schema.Boolean),
})
export type AskUserQuestion = typeof AskUserQuestion.Type
const decodeAskUserQuestion = Schema.decodeUnknownOption(AskUserQuestion)

/** The question an `ask_user` call asks, which the person answers with `user.answer`. */
export const askUserQuestion = (call: ToolCall): AskUserQuestion | undefined =>
	call.kind === "custom" && call.server === undefined && call.name === "ask_user"
		? Option.getOrUndefined(decodeAskUserQuestion(call.input))
		: undefined

/** Whether the question takes the person's own words: it allows them, or offers nothing to pick. */
export const takesText = (question: AskUserQuestion): boolean =>
	question.allow_text === true || (question.options ?? []).length === 0

/** The selection after the person picks or unpicks `value`. */
export const pickedSelection = (
	question: AskUserQuestion,
	selection: ReadonlyArray<string>,
	value: string,
	picked: boolean,
): ReadonlyArray<string> =>
	!picked
		? selection.filter((item) => item !== value)
		: question.multi_select === true
			? [...selection.filter((item) => item !== value), value]
			: [value]

/** The answers a waiting call takes: approval for a server or workspace tool, a result for a custom tool, an answer for a question. */
export const answerKindOf = (
	call: ToolCall,
): ReadonlyArray<"allow" | "deny" | "result" | "answer" | "accept" | "decline"> =>
	asksForInput(call)
		? ["accept", "decline"]
		: askUserQuestion(call) !== undefined
			? ["answer"]
			: call.kind === "custom"
				? ["result"]
				: ["allow", "deny"]

export const answerQuestionEvent = (
	id: string,
	selection: ReadonlyArray<string>,
	text: string,
) => ({
	type: "user.answer" as const,
	question_id: id,
	selection,
	...(text.trim() === "" ? {} : { text: text.trim() }),
})
