import { ASK_USER_TOOL, AskUserInput, askUserAnswerFault } from "@checkfu/pi/session-protocol"
import { MAX_DENY_MESSAGE_LENGTH } from "@checkfu/sdk/Limits"
import type { ToolCall } from "@checkfu/sdk/SessionFold"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import type { CheckfuClient } from "../Client.ts"

export type WaitingCall = Pick<ToolCall, "awaits" | "name" | "server" | "input" | "inputTruncated">

/** A printed call, and whether all of its arguments were printed. */
export interface ShownCall {
	readonly call: WaitingCall
	readonly whole: boolean
}

type SentEvent = Parameters<
	CheckfuClient["api"]["sessions"]["sendEvents"]
>[0]["payload"]["events"][number]

export type TypedAnswer =
	| { readonly _tag: "send"; readonly toolUseId: string; readonly event: SentEvent }
	| { readonly _tag: "show"; readonly toolUseId: string; readonly call: WaitingCall }
	| { readonly _tag: "refuse"; readonly reason: string }

const decodeQuestion = Schema.decodeUnknownOption(AskUserInput)

export const questionOf = (call: WaitingCall): AskUserInput | undefined =>
	call.awaits === "result" && call.name === ASK_USER_TOOL
		? Option.getOrUndefined(decodeQuestion(call.input))
		: undefined

const decodeJsonObject = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.JsonObject))
const decodeInputRequests = Schema.decodeUnknownOption(
	Schema.Struct({ input_requests: Schema.JsonObject }),
)

const requestKeysOf = (call: WaitingCall): ReadonlyArray<string> =>
	Option.match(decodeInputRequests(call.input), {
		onNone: () => [],
		onSome: ({ input_requests }) => Object.keys(input_requests),
	})

const isInputResult = Schema.is(Schema.Struct({ action: Schema.String }))

/** Whether the session reads a result for every request in this text; it declines a request without one. */
const answersEveryRequest = (call: WaitingCall, text: string): boolean =>
	Option.match(decodeJsonObject(text), {
		onNone: () => false,
		onSome: (answer) => {
			const keys = requestKeysOf(call)
			return (
				(keys.length === 1 && isInputResult(answer)) ||
				keys.every((key) => Object.hasOwn(answer, key) && isInputResult(answer[key]))
			)
		},
	})

/** The JSON results that answer an MCP server's request for input: to accept it, and to decline it. */
export const inputResultsOf = (
	call: WaitingCall,
): { readonly accept: string; readonly decline: string } | undefined => {
	if (call.awaits !== "result" || call.server === undefined) {
		return undefined
	}
	const keys = requestKeysOf(call)
	const resultOf = (result: Schema.JsonObject) =>
		JSON.stringify(keys.length > 1 ? Object.fromEntries(keys.map((key) => [key, result])) : result)
	return {
		accept: resultOf({ action: "accept", content: {} }),
		decline: resultOf({ action: "decline" }),
	}
}

export const callLabel = (call: WaitingCall): string =>
	call.awaits === "confirmation"
		? `${call.server ?? "MCP server"}: ${call.name}`
		: questionOf(call) !== undefined
			? "question"
			: call.server === undefined
				? `custom tool ${call.name}`
				: `${call.server} asks for input for ${call.name}`

/** What to type after `/answer` for this call. */
export const answerForm = (call: WaitingCall): string => {
	if (inputResultsOf(call) !== undefined) {
		return "JSON"
	}
	const question = questionOf(call)
	if ((question?.options ?? []).length === 0) {
		return "TEXT"
	}
	const option = question?.multi_select === true ? "OPTION[,OPTION]" : "OPTION"
	return question?.allow_text === true ? `${option} or TEXT` : option
}

const refuse = (reason: string): TypedAnswer => ({ _tag: "refuse", reason })

const selectionOf = (question: AskUserInput, text: string): ReadonlyArray<string> => {
	const values = new Set((question.options ?? []).map(({ value }) => value))
	if (values.has(text)) {
		return [text]
	}
	const parts = text.split(",").map((part) => part.trim())
	return question.multi_select === true && parts.every((part) => values.has(part)) ? parts : []
}

/**
 * Reads `/allow`, `/deny`, `/answer` and `/show`; any other line is `undefined`.
 *
 * `shown` holds the calls printed since the last typed line, so a command
 * without an id is refused when the waiting call changed while it was typed.
 */
export const readTypedAnswer = (
	line: string,
	waiting: ReadonlySet<string>,
	shown: ReadonlyMap<string, ShownCall>,
): TypedAnswer | undefined => {
	const [, command, rest = ""] =
		/^\/(allow|deny|answer|show)(?:\s+([\s\S]*))?$/u.exec(line.trim()) ?? []
	if (command === undefined) {
		return undefined
	}
	const [first = ""] = rest.split(/\s/u, 1)
	const named = waiting.has(first) || first.startsWith("sevt_")
	if (!named && waiting.size === 0) {
		return refuse("No tool call waits for an answer.")
	}
	const [only = ""] = waiting
	if (!named && (waiting.size > 1 || shown.size !== 1 || !shown.has(only))) {
		const calls = Array.from(waiting, (id) => {
			const call = shown.get(id)?.call
			return `  /${command} ${id}${call === undefined ? "" : ` (${callLabel(call)})`}`
		})
		return refuse(["Name the call to answer:", ...calls].join("\n"))
	}
	const toolUseId = named ? first : only
	const text = named ? rest.slice(first.length).trim() : rest.trim()
	const printed = shown.get(toolUseId)
	if (!waiting.has(toolUseId)) {
		return refuse(`${toolUseId} does not wait for an answer.`)
	}
	if (printed === undefined) {
		return refuse(
			`This connection did not show what ${toolUseId} would do. Read its use event, then answer it with checkfu sessions:events send.`,
		)
	}
	const { call, whole } = printed
	if (command === "show") {
		return { _tag: "show", toolUseId, call }
	}
	const send = (event: SentEvent): TypedAnswer => ({ _tag: "send", toolUseId, event })
	if (call.awaits === "confirmation") {
		if (command === "answer") {
			return refuse(`${toolUseId} waits for /allow or /deny.`)
		}
		if (command === "allow") {
			if (call.inputTruncated) {
				return refuse(
					`The log keeps only part of this call's arguments, so it cannot be allowed here. /show ${toolUseId} prints that part, and /deny ${toolUseId} refuses the call.`,
				)
			}
			if (!whole) {
				return refuse(
					`Only the start of this call's arguments was shown. Read all of them with /show ${toolUseId}, then type /allow ${toolUseId}.`,
				)
			}
			return text === ""
				? send({ type: "user.tool_confirmation", tool_use_id: toolUseId, result: "allow" })
				: refuse("/allow takes only the id of a waiting call.")
		}
		return text.length > MAX_DENY_MESSAGE_LENGTH
			? refuse(`The reason is longer than ${MAX_DENY_MESSAGE_LENGTH} characters.`)
			: send({
					type: "user.tool_confirmation",
					tool_use_id: toolUseId,
					result: "deny",
					...(text === "" ? {} : { deny_message: text }),
				})
	}
	if (command !== "answer") {
		return refuse(`${toolUseId} waits for /answer.`)
	}
	const question = questionOf(call)
	if (question === undefined) {
		const results = inputResultsOf(call)
		if (results !== undefined && !answersEveryRequest(call, text)) {
			return refuse(
				`${call.server} asked for input, and this answer is not a JSON result for each request, so a request would be declined. Type /answer ${toolUseId} ${results.accept} with your values in content, or /answer ${toolUseId} ${results.decline}`,
			)
		}
		return text === ""
			? refuse("The answer needs text.")
			: send({
					type: "user.custom_tool_result",
					custom_tool_use_id: toolUseId,
					content: [{ type: "text", text }],
				})
	}
	const selection = selectionOf(question, text)
	const answer = selection.length > 0 || text === "" ? { selection } : { selection, text }
	const fault = askUserAnswerFault(question, answer)
	if (fault === undefined) {
		return send({ type: "user.answer", question_id: toolUseId, ...answer })
	}
	const options = (question.options ?? []).map(({ value }) => JSON.stringify(value))
	return refuse(options.length === 0 ? fault : `${fault} Its options: ${options.join(", ")}.`)
}
