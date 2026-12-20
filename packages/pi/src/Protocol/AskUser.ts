import * as Schema from "effect/Schema"
import type { CustomTool } from "./Connectors.ts"

/** The built-in tool that asks the person a question and waits for their answer. */
export const ASK_USER_TOOL = "ask_user"

export const MAX_ASK_USER_OPTIONS = 20

const Label = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))

/** What an `ask_user` call asks: a question, with options to pick from or free text, or both. */
export const AskUserInput = Schema.Struct({
	question: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2000)),
	options: Schema.optionalKey(
		Schema.Array(Schema.Struct({ label: Label, value: Label })).check(
			Schema.isMaxLength(MAX_ASK_USER_OPTIONS),
		),
	),
	multi_select: Schema.optionalKey(Schema.Boolean),
	allow_text: Schema.optionalKey(Schema.Boolean),
})
export type AskUserInput = typeof AskUserInput.Type

/** Why a question cannot be asked as the model gave it, or `undefined` when it can. */
export const askUserQuestionFault = (input: AskUserInput): string | undefined => {
	const seen = new Set<string>()
	for (const { value } of input.options ?? []) {
		if (seen.has(value)) {
			return `The question offers the value ${JSON.stringify(value)} twice: give each option its own value.`
		}
		seen.add(value)
	}
	return undefined
}

/** What the person answered: the values they picked, and their own words when the question allows them. */
export const AskUserAnswer = Schema.Struct({
	selection: Schema.Array(Schema.String),
	text: Schema.optionalKey(Schema.String),
})
export type AskUserAnswer = typeof AskUserAnswer.Type

/** Why `answer` does not fit `question`, or `undefined` when it does. */
export const askUserAnswerFault = (
	question: AskUserInput,
	answer: AskUserAnswer,
): string | undefined => {
	const options = question.options ?? []
	const known = new Set(options.map((option) => option.value))
	const unknown = answer.selection.filter((value) => !known.has(value))
	if (unknown.length > 0) {
		return `The question has no option ${unknown.map((value) => JSON.stringify(value)).join(", ")}.`
	}
	if (new Set(answer.selection).size !== answer.selection.length) {
		return "The selection names an option twice."
	}
	if (answer.selection.length > 1 && question.multi_select !== true) {
		return "The question takes one option."
	}
	const text = answer.text ?? ""
	if (text !== "" && question.allow_text !== true && options.length > 0) {
		return "The question takes no text."
	}
	if (answer.selection.length === 0 && text === "") {
		return options.length === 0 ? "The answer needs text." : "The answer needs an option or text."
	}
	return undefined
}

/** The tool's declaration, given to the model like an agent's own custom tool. */
const askUserTool: CustomTool = {
	type: "custom",
	name: ASK_USER_TOOL,
	description:
		"Ask the person a question and wait for their answer. Give options to pick from, set multi_select to let them pick several, and set allow_text to let them answer in their own words; a question without options takes text. The result is JSON: {selection: the picked values, text?}.",
	input_schema: {
		type: "object",
		properties: {
			question: { type: "string", minLength: 1, maxLength: 2000 },
			options: {
				type: "array",
				maxItems: MAX_ASK_USER_OPTIONS,
				items: {
					type: "object",
					properties: {
						label: { type: "string", minLength: 1, maxLength: 200 },
						value: { type: "string", minLength: 1, maxLength: 200 },
					},
					required: ["label", "value"],
					additionalProperties: false,
				},
			},
			multi_select: { type: "boolean" },
			allow_text: { type: "boolean" },
		},
		required: ["question"],
		additionalProperties: false,
	},
}

/** An agent's custom tools with `ask_user` beside them, unless one of its own already has the name. */
export const withAskUser = (tools: ReadonlyArray<CustomTool>): ReadonlyArray<CustomTool> =>
	tools.some(({ name }) => name === ASK_USER_TOOL) ? tools : [...tools, askUserTool]
