import { FileId } from "@checkfu/domain/File"
import { MAX_MESSAGE_TEXT_LENGTH } from "@checkfu/domain/Session"
import { MAX_CHANNEL_MESSAGE_FILES } from "@checkfu/sdk/Limits"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { isArtifactCaptureDirectory, MAX_TOOL_ARTIFACT_FILE_BYTES } from "./SessionArtifactTool.ts"
import type { ArtifactCapturePath, SavedSessionFile } from "./SessionArtifactTool.ts"
import { SESSION_OUTPUTS_PATH } from "./SessionOutputs.ts"
import type { OutputFiles } from "./SessionOutputs.ts"
import type { WorkspaceToolResult } from "./WorkspaceTools.ts"

export const ChannelMessageArguments = Schema.Struct({
	text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_MESSAGE_TEXT_LENGTH)),
	conversation_id: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^chc_[0-9a-f]{48}$/u))),
	files: Schema.optionalKey(
		Schema.Array(Schema.String).check(Schema.isMaxLength(MAX_CHANNEL_MESSAGE_FILES)),
	),
	take_replies: Schema.optionalKey(Schema.Boolean),
})

const decodeArguments = Schema.decodeUnknownOption(ChannelMessageArguments)

export const SentChannelMessage = Schema.Union([
	Schema.Struct({
		ok: Schema.Literal(true),
		id: Schema.String,
		conversation_id: Schema.String,
		takes_replies: Schema.optionalKey(Schema.Boolean),
	}),
	Schema.Struct({ ok: Schema.Literal(false), message: Schema.String }),
])
export type SentChannelMessage = typeof SentChannelMessage.Type

export const ChannelMessageCalls = {
	sessionChannelMessage: {
		args: Schema.Tuple([
			Schema.String,
			Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
			Schema.String,
			Schema.String,
			Schema.Array(FileId),
			Schema.optionalKey(Schema.Boolean),
		]),
		result: SentChannelMessage,
	},
}

interface ChannelMessagePorts {
	readonly capture: (directory: string) => Pick<OutputFiles, "read">
	readonly saveFile: (path: ArtifactCapturePath, bytes: Uint8Array) => Promise<SavedSessionFile>
	readonly send: (
		conversationId: string,
		text: string,
		files: ReadonlyArray<FileId>,
		takeReplies: boolean,
	) => Promise<SentChannelMessage>
}

const told = (text: string, isError: boolean): WorkspaceToolResult => ({
	content: [{ type: "text", text }],
	isError,
})

const repliesNote = (taken: boolean) =>
	taken
		? " Replies in its thread come to this session."
		: " The platform did not name the message, so replies to it do not come to this session. Do not send it again."

export const sendChannelMessage = async (
	args: unknown,
	ports: ChannelMessagePorts,
): Promise<WorkspaceToolResult> => {
	const decoded = Option.getOrUndefined(decodeArguments(args))
	if (decoded === undefined) {
		return told(
			`send_channel_message needs text, conversation_id only as a chc_ ID the channel issued, and at most ${MAX_CHANNEL_MESSAGE_FILES} files.`,
			true,
		)
	}
	const files: Array<FileId> = []
	for (const file of decoded.files ?? []) {
		const directory = file.slice(0, file.lastIndexOf("/"))
		const path = file.slice(directory.length + 1)
		if (!isArtifactCaptureDirectory(directory) || path === "") {
			return told(
				`${file} is not an absolute path to a file under /workspace or ${SESSION_OUTPUTS_PATH}.`,
				true,
			)
		}
		const bytes = await ports
			.capture(directory)
			.read(path, MAX_TOOL_ARTIFACT_FILE_BYTES)
			.catch(() => null)
		if (bytes === null) {
			return told(`${file} could not be read.`, true)
		}
		const saved = await ports.saveFile({ directory, path }, bytes)
		if (!saved.ok) {
			return told(saved.message, true)
		}
		files.push(FileId.make(saved.file_id))
	}
	const takeReplies = decoded.take_replies === true
	const sent = await ports.send(decoded.conversation_id ?? "", decoded.text, files, takeReplies)
	return sent.ok
		? told(
				`Sent message ${sent.id} to conversation ${sent.conversation_id}.${takeReplies ? repliesNote(sent.takes_replies === true) : ""}`,
				false,
			)
		: told(sent.message, true)
}
