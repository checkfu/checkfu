import type { ToolCall } from "@checkfu/sdk/SessionFold"
import { Option, Schema } from "effect"
import type { AnswerKind } from "./effect-ui/SessionActions.ts"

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

const answerQuestionEvent = (id: string, selection: ReadonlyArray<string>, text: string) => ({
	type: "user.answer" as const,
	question_id: id,
	selection,
	...(text.trim() === "" ? {} : { text: text.trim() }),
})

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
		case "result":
			return customResultEvent(id, value, failed)
		case "answer":
			return answerQuestionEvent(id, selection, value)
	}
}
