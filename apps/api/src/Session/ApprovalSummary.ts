import { MAX_APPROVAL_SUMMARY_LENGTH } from "@checkfu/sdk/Limits"
import { BUILTIN_TOOL_SERVER } from "@checkfu/sdk/Schemas"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"

const Path = Schema.Struct({ path: Schema.String })
const Bash = Schema.Struct({ command: Schema.String })
const Write = Schema.Struct({ path: Schema.String, content: Schema.String })
const Edit = Schema.Struct({ path: Schema.String, edits: Schema.Array(Schema.Unknown) })
const ChannelMessage = Schema.Struct({
	text: Schema.String,
	conversation_id: Schema.optionalKey(Schema.String),
	files: Schema.optionalKey(Schema.Array(Schema.String)),
	take_replies: Schema.optionalKey(Schema.Boolean),
})
const decodePath = Schema.decodeUnknownOption(Path)
const decodeBash = Schema.decodeUnknownOption(Bash)
const decodeWrite = Schema.decodeUnknownOption(Write)
const decodeEdit = Schema.decodeUnknownOption(Edit)
const decodeChannelMessage = Schema.decodeUnknownOption(ChannelMessage)

const oneLine = (text: string) => text.replaceAll(/\s+/gu, " ").trim()

const bounded = (text: string) => {
	const line = oneLine(text)
	return line.length <= MAX_APPROVAL_SUMMARY_LENGTH
		? line
		: `${line.slice(0, MAX_APPROVAL_SUMMARY_LENGTH - 1)}…`
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`

const builtinSummary = (name: string, input: unknown): Option.Option<string> => {
	switch (name) {
		case "bash":
			return Option.map(decodeBash(input), ({ command }) => `Run: ${command}`)
		case "write":
			return Option.map(
				decodeWrite(input),
				({ path, content }) =>
					`Write ${path} (${plural(new TextEncoder().encode(content).byteLength, "byte")})`,
			)
		case "edit":
			return Option.map(
				decodeEdit(input),
				({ path, edits }) => `Edit ${path} (${plural(edits.length, "change")})`,
			)
		case "delete":
			return Option.map(decodePath(input), ({ path }) => `Delete ${path}`)
		case "send_channel_message":
			return Option.map(
				decodeChannelMessage(input),
				({ text, conversation_id, files = [], take_replies }) =>
					`Send ${files.length === 0 ? "" : `${files.join(", ")} `}to ${conversation_id ?? "this conversation"}${take_replies === true ? " and take its replies" : ""}: ${text.split("\n")[0] ?? ""}`,
			)
		default:
			return Option.none()
	}
}

/**
 * One line a person reads before approving a call: what a built-in tool will do, or the call's
 * input when the tool has no summary of its own or its input lacks a field the summary needs.
 * Null for a call with no input to show.
 */
export const approvalSummary = (call: {
	readonly name: string
	readonly server: string | null | undefined
	readonly input: unknown
}): string | null => {
	const own =
		call.server === BUILTIN_TOOL_SERVER ? builtinSummary(call.name, call.input) : Option.none()
	if (Option.isSome(own)) {
		return bounded(own.value)
	}
	const json = JSON.stringify(call.input ?? null)
	return json === "{}" || json === "null" ? null : bounded(json)
}
