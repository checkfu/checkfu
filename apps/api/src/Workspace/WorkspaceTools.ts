import {
	piWorkspaceExtension,
	READ_ONLY_WORKSPACE_TOOLS,
	toolParameters,
	WORKSPACE_TOOL_OPTIONS,
	workspaceOutputLimits,
} from "@checkfu/pi/workspace"
export {
	toolParameters,
	MAX_INLINE_IMAGE_BYTES,
	COMMAND_HEAD_BYTES,
	COMMAND_TAIL_BYTES,
	COMMAND_OUTPUT_LINES,
	WORKSPACE_TOOL_OPTIONS,
	workspaceOutputLimits,
} from "@checkfu/pi/workspace"
import type { WorkspaceTool, WorkspaceToolCall, WorkspaceToolResult } from "@checkfu/pi/workspace"
import { REQUEST_CONNECTION_TOOL } from "@checkfu/pi/session-protocol"
export type { WorkspaceTool, WorkspaceToolCall, WorkspaceToolResult } from "@checkfu/pi/workspace"
import { MAX_ARTIFACT_PATH_LENGTH, MAX_INLINE_FILE_BYTES } from "@checkfu/sdk/Limits"
import { MAX_MOUNT_PATH_LENGTH, MEMORY_MOUNT_ROOT } from "@checkfu/sdk/Schemas"
import { ARTIFACT_MOUNT_ROOT, FILE_MOUNT_ROOT, SKILL_MOUNT_ROOT } from "@checkfu/domain/Session"
import * as Predicate from "effect/Predicate"
import { SESSION_OUTPUTS_PATH, WORKING_DIRECTORY, WORKSPACE_PROMPT } from "./WorkspacePolicy.ts"
import * as Schema from "effect/Schema"
import { ArtifactToolArguments } from "./ArtifactTool.ts"
import { ChannelMessageArguments } from "./ChannelMessageTool.ts"
import { ConnectionRequestArguments } from "./ConnectionRequestTool.ts"
import {
	DEFAULT_HISTORY_LIMIT,
	DIFF_TOOL_NAME,
	DiffArguments,
	HISTORY_TOOL_NAME,
	HistoryArguments,
	MAX_HISTORY_LIMIT,
	RESTORE_TOOL_NAME,
	RestoreArguments,
} from "./WorkspaceHistoryTools.ts"
import {
	MAX_TOOL_ARTIFACT_FILE_BYTES,
	MAX_TOOL_ARTIFACT_FILES,
	MAX_TOOL_ARTIFACT_TOTAL_BYTES,
} from "./SessionArtifactTool.ts"

const MEBIBYTE = 1024 * 1024

export const BASH_SECONDS = 120
export const MAX_BASH_SECONDS = 600
/** How long a command may run in all when the call waits only so long for it and sets no timeout. */
export const BASH_BACKGROUND_SECONDS = 3600

const BashToolArguments = Schema.Struct({
	command: Schema.String.check(Schema.isMinLength(1)),
	cwd: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
	timeout: Schema.optionalKey(
		Schema.Int.check(
			Schema.isGreaterThanOrEqualTo(1),
			Schema.isLessThanOrEqualTo(MAX_BASH_SECONDS),
		),
	),
	wait_seconds: Schema.optionalKey(
		Schema.Int.check(
			Schema.isGreaterThanOrEqualTo(0),
			Schema.isLessThanOrEqualTo(MAX_BASH_SECONDS),
		),
	),
})

export const decodeBashToolArguments = Schema.decodeUnknownOption(BashToolArguments)

const CopyFileArguments = Schema.Struct({
	source: Schema.String.check(
		Schema.isMinLength(1),
		Schema.isMaxLength(MAX_MOUNT_PATH_LENGTH + 1 + MAX_ARTIFACT_PATH_LENGTH * 2),
	),
	path: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_MOUNT_PATH_LENGTH)),
})
export type CopyFileArguments = typeof CopyFileArguments.Type
export const decodeCopyFileArguments = Schema.decodeUnknownOption(CopyFileArguments)

export const BASH_TOOL: WorkspaceTool = {
	name: "bash",
	description: `Run bash on Linux. Use /workspace (default cwd) for working files. Write deliverables to ${SESSION_OUTPUTS_PATH} to save them for the user. File tools share these and mounted /mnt/skills, /mnt/artifacts, /mnt/session/uploads, and /mnt/memory paths. Writable memory edits sync back. Use copy_file when you want a writable copy of a read-only mounted File, Artifact or Skill. Sleep preserves workspace and outputs but stops processes and discards other installs. Setup runs at startup. Includes git, node, npm, python3, pip, venv, ripgrep, jq, curl, unzip and zstd. Only allowed HTTP(S) hosts are reachable. Clone over HTTPS. Mount credentials are injected outside the machine. Redirect long or background output to a file. Combined stdout and stderr may be truncated. Timeout kills commands after ${BASH_SECONDS}s by default (max ${MAX_BASH_SECONDS}s). For a command that may take longer, set \`wait_seconds\` (max ${MAX_BASH_SECONDS}): if it still runs then, it goes on as a background process for up to ${BASH_BACKGROUND_SECONDS / 60} minutes, or \`timeout\` seconds, and the call returns its ID. Use shell find above 100,000 entries.`,
	parameters: toolParameters(BashToolArguments),
}

export const COPY_FILE_TOOL: WorkspaceTool = {
	name: "copy_file",
	description: `Copy one mounted File, Artifact, or Skill byte for byte into /workspace. Provide the absolute mounted file as source and a new absolute path under /workspace. Each copy accepts up to ${MAX_INLINE_FILE_BYTES / MEBIBYTE} MiB and leaves the original unchanged.`,
	parameters: toolParameters(CopyFileArguments),
}

export const ARTIFACT_TOOL: WorkspaceTool = {
	name: "save_artifact",
	description: `Save an absolute directory under /workspace or /mnt/session/outputs as a named artifact. Reuse its name to version changes. For inherited files, set made_from to the mounted artifact path, read its README.md and omit inherited paths. An empty directory works if everything is inherited. To save the next version of an artifact mounted read and write, give save_to its mount path in place of name: files in directory are added or replaced, paths in remove are taken out, and the rest are kept. Every session that mounts it read and write can replace its files; only changes made at the same time are refused. Earlier versions stay. Excludes .git. Include source files in the limits of ${MAX_TOOL_ARTIFACT_FILES} regular files, ${MAX_TOOL_ARTIFACT_FILE_BYTES / MEBIBYTE} MiB each and ${MAX_TOOL_ARTIFACT_TOTAL_BYTES / MEBIBYTE} MiB total.`,
	parameters: toolParameters(ArtifactToolArguments),
}

export const HISTORY_TOOL: WorkspaceTool = {
	name: HISTORY_TOOL_NAME,
	description: `List the saved commits of /workspace and ${SESSION_OUTPUTS_PATH}, newest first, each with its ID, time and message. The files are saved as a commit when a turn ends and when the machine sleeps, so work since then is not listed. \`limit\` is ${DEFAULT_HISTORY_LIMIT} when left out and at most ${MAX_HISTORY_LIMIT}.`,
	parameters: toolParameters(HistoryArguments),
}

export const DIFF_TOOL: WorkspaceTool = {
	name: DIFF_TOOL_NAME,
	description: `Show the files changed between two saved commits and a unified patch of the text files. \`to\` is the newest commit when left out, and \`from\` is the commit before \`to\`. A long patch is cut short. Get commit IDs from ${HISTORY_TOOL_NAME}.`,
	parameters: toolParameters(DiffArguments),
}

export const RESTORE_TOOL: WorkspaceTool = {
	name: RESTORE_TOOL_NAME,
	description: `Put the files of /workspace and ${SESSION_OUTPUTS_PATH} back to an earlier commit listed by ${HISTORY_TOOL_NAME}. The current files are saved first and the restore is a new commit, so it can be undone by restoring a later commit. The machine sleeps, which stops running processes.`,
	parameters: toolParameters(RestoreArguments),
}

export const CHANNEL_MESSAGE_TOOL: WorkspaceTool = {
	name: "send_channel_message",
	description:
		"Send a chat update. Omit conversation_id for the original conversation or pass chc_... for one that has messaged this agent’s channel. files takes absolute paths under /workspace or /mnt/session/outputs and adds a 24-hour download link for each. take_replies: true, where the agent allows it, starts a new Slack thread whose replies come to this session. In the session of a chat, your answer to a chat message is posted by itself; your answer in a turn that something else started is not. Requires approval unless allowed. Limit 5 messages per conversation per minute.",
	parameters: toolParameters(ChannelMessageArguments),
}

export const CONNECTION_REQUEST_TOOL: WorkspaceTool = {
	name: REQUEST_CONNECTION_TOOL,
	description:
		"Pass a service catalog ID for a short-lived connection link. Share it only in your reply to this person. Once connected, their next message can use the account.",
	parameters: toolParameters(ConnectionRequestArguments),
}

const encoder = new TextEncoder()
const byteLength = (text: string): number => encoder.encode(text).byteLength

const textOf = (result: WorkspaceToolResult): string =>
	result.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")

type OutputLimits = ReturnType<typeof workspaceOutputLimits>

const fits = (text: string, { maxBytes, maxLines }: OutputLimits): boolean =>
	byteLength(text) <= maxBytes && text.split("\n").length <= maxLines

export const boundWorkspaceResult = (
	tool: string,
	result: WorkspaceToolResult,
): WorkspaceToolResult => {
	const limits = workspaceOutputLimits(tool)
	const { maxBytes, maxLines } = limits
	const text = textOf(result)
	if (fits(text, limits)) {
		return result
	}
	const bytes = byteLength(text)
	const lines = text.split("\n").length
	if (!result.isError && !READ_ONLY_WORKSPACE_TOOLS.has(tool)) {
		return result
	}
	return {
		content: [
			{
				type: "text",
				text: `${tool} returned ${bytes} bytes in ${lines} lines, more than the ${maxBytes} bytes or ${maxLines} lines one call can return. Ask for less: a narrower path or pattern, a lower limit, fewer context lines, or a later offset.`,
			},
		],
		isError: true,
	}
}

/**
 * The whole text of a successful read-only call over its tool's limits, which is saved to a file
 * instead of refused; undefined for a result that fits, a failure, or a call that changed files.
 */
export const oversizedWorkspaceText = (
	tool: string,
	result: WorkspaceToolResult,
): string | undefined => {
	if (result.isError || !READ_ONLY_WORKSPACE_TOOLS.has(tool)) {
		return undefined
	}
	const text = textOf(result)
	return fits(text, workspaceOutputLimits(tool)) ? undefined : text
}

/** Lines of a saved result shown in the call's answer. */
const SAVED_PREVIEW_LINES = 40
/** Characters of a saved result shown in the call's answer, for a result of few long lines. */
const SAVED_PREVIEW_CHARS = 4000

/** The answer for a result saved whole at `path`: where it is, how to ask for less, how it begins. */
export const savedWorkspaceResult = (
	tool: string,
	text: string,
	path: string,
): WorkspaceToolResult => {
	const lines = text.split("\n")
	const head = lines.slice(0, SAVED_PREVIEW_LINES).join("\n").slice(0, SAVED_PREVIEW_CHARS)
	return {
		content: [
			{
				type: "text",
				text: [
					`${tool} returned ${byteLength(text)} bytes in ${lines.length} lines, more than one call returns. The whole result is saved at ${path}: read it with read and an offset, a page at a time.`,
					"Or ask for less: a narrower path or pattern, a lower limit, fewer context lines, or a later offset.",
					"It begins:",
					head,
				].join("\n"),
			},
		],
		isError: false,
	}
}

const declaredOnly = (): Promise<never> =>
	Promise.reject(new Error("Workspace tools run in the session's workspace, not here."))

const DECLARATIONS_ONLY = {
	fs: {
		stat: declaredOnly,
		readFile: declaredOnly,
		writeFile: declaredOnly,
		mkdir: declaredOnly,
		rm: declaredOnly,
		find: declaredOnly,
		grep: declaredOnly,
		readdir: declaredOnly,
	},
}

export const MAX_GREP_PATTERN_LENGTH = 1000

const QUANTIFIER = /^(?:[*+?]|\{(\d+)(,?)(\d*)\})/u

/** The quantifier at `at`: its length, and whether it lets what it follows match more than once. */
const quantifierAt = (pattern: string, at: number) => {
	const found = QUANTIFIER.exec(pattern.slice(at))
	if (found === null) {
		return undefined
	}
	const [text, least, comma, most] = found
	const repeats =
		text === "*" ||
		text === "+" ||
		(least !== undefined && (comma === "," ? most === "" || Number(most) > 1 : Number(least) > 1))
	return { length: text.length, repeats }
}

/**
 * Whether a group that can match more than once holds a repeat or a choice, such as (a+)+ or
 * (a|a)*: a backtracking engine tries every way such a group can split a line, which doubles with
 * each character.
 */
const repeatsAnAmbiguousGroup = (pattern: string): boolean => {
	const open: Array<{ ambiguous: boolean }> = [{ ambiguous: false }]
	let at = 0
	while (at < pattern.length) {
		const char = pattern[at]
		const current = open.at(-1)
		if (char === "\\") {
			at += 2
		} else if (char === "[") {
			at += 1
			while (at < pattern.length && pattern[at] !== "]") {
				at += pattern[at] === "\\" ? 2 : 1
			}
			at += 1
		} else if (char === "(") {
			open.push({ ambiguous: false })
			at += 1
			if (pattern[at] === "?") {
				const named = /^\?(?::|=|!|<=|<!|<[^>]*>)/u.exec(pattern.slice(at))
				at += named?.[0].length ?? 1
			}
			continue
		} else if (char === ")" && open.length > 1) {
			const closed = open.pop()
			const quantifier = quantifierAt(pattern, at + 1)
			if (closed?.ambiguous === true && quantifier?.repeats === true) {
				return true
			}
			const parent = open.at(-1)
			if (parent !== undefined && (closed?.ambiguous === true || quantifier !== undefined)) {
				parent.ambiguous = true
			}
			at += 1 + (quantifier?.length ?? 0)
			continue
		} else if (char === "|") {
			if (current !== undefined) {
				current.ambiguous = true
			}
			at += 1
		} else {
			at += 1
		}
		const quantifier = quantifierAt(pattern, at)
		if (quantifier !== undefined) {
			if (current !== undefined) {
				current.ambiguous = true
			}
			at += quantifier.length
		}
	}
	return false
}

/** Why a grep pattern is refused before it reaches the workspace, or undefined when it may run. */
const OVERLAP_SAMPLES = [
	...Array.from({ length: 256 }, (_, code) => String.fromCodePoint(code)),
	"\u2028",
	"\u3000",
	"\u4e2d",
]

/** The atom as a pattern of one character; a group, a backreference or an atom that does not compile gives none. */
const oneCharacter = (atom: string) => {
	if (atom.startsWith("(") || /^\\[1-9k]/u.test(atom)) {
		return undefined
	}
	try {
		return new RegExp(`^(?:${atom})$`, "i")
	} catch {
		return undefined
	}
}

/** Whether some character matches both atoms; an atom with no one-character pattern matches all. */
const atomsOverlap = (left: string, right: string): boolean => {
	const a = oneCharacter(left)
	const b = oneCharacter(right)
	return a === undefined || b === undefined || OVERLAP_SAMPLES.some((c) => a.test(c) && b.test(c))
}

/**
 * Whether two unbounded repeats follow each other, with nothing required between them that the first cannot match,
 * and can match the same characters, such as \d*\d*x or .*.*x: a backtracking engine tries every way they can share a
 * line, which takes the line's length to the power of their count.
 */
const repeatsTwiceInARow = (pattern: string): boolean => {
	const opened: Array<ReadonlyArray<string>> = []
	let run: ReadonlyArray<string> = []
	let at = 0
	while (at < pattern.length) {
		const start = at
		const char = pattern[at]
		if (char === "(") {
			opened.push(run)
			at += 1
			if (pattern[at] === "?") {
				const named = /^\?(?::|=|!|<=|<!|<[^>]*>)/u.exec(pattern.slice(at))
				at += named?.[0].length ?? 1
			}
			continue
		}
		if (char === "|") {
			run = opened.at(-1) ?? []
			at += 1
			continue
		}
		let atom: string
		if (char === ")") {
			const before = opened.pop() ?? []
			at += 1
			if (quantifierAt(pattern, at) === undefined) {
				continue
			}
			run = before
			atom = "()"
		} else {
			if (char === "\\") {
				at += 2
			} else if (char === "[") {
				at += 1
				while (at < pattern.length && pattern[at] !== "]") {
					at += pattern[at] === "\\" ? 2 : 1
				}
				at += 1
			} else {
				at += 1
			}
			atom = pattern.slice(start, at)
			if (char === "^" || char === "$" || /^\\[bB]$/u.test(atom)) {
				continue
			}
		}
		const found = QUANTIFIER.exec(pattern.slice(at))
		const [text = "", least = "", comma = "", most = ""] = found ?? []
		at += text.length
		if (pattern[at] === "?" && text !== "") {
			at += 1
		}
		const unbounded = text === "*" || text === "+" || (comma === "," && most === "")
		const optional = text === "?" || text === "*" || (text.startsWith("{") && Number(least) === 0)
		if (!unbounded) {
			if (!optional) {
				run = []
			}
			continue
		}
		const overlapping = run.some((repeat) => atomsOverlap(repeat, atom))
		if (overlapping) {
			return true
		}
		run = optional ? [...run, atom] : [atom]
	}
	return false
}

export const grepPatternRefusal = (call: WorkspaceToolCall): string | undefined => {
	if (
		call.name !== "grep" ||
		!Predicate.isObject(call.arguments) ||
		call.arguments["regex"] !== true
	) {
		return undefined
	}
	const query = call.arguments["query"]
	if (typeof query !== "string") {
		return undefined
	}
	if (query.length > MAX_GREP_PATTERN_LENGTH) {
		return `A regular expression may be at most ${MAX_GREP_PATTERN_LENGTH} characters; this one is ${query.length}.`
	}
	try {
		new RegExp(query)
	} catch (error) {
		return `${error instanceof Error ? error.message : String(error)}. Fix the pattern, or search for the text as written without regex: true.`
	}
	if (repeatsAnAmbiguousGroup(query)) {
		return "This regular expression repeats a group that holds a repeat or a choice, such as (a+)+ or (a|b)*, which can take too long on one line. Write it without that, for example with a character class such as [ab]*, or run rg with bash."
	}
	return repeatsTwiceInARow(query)
		? String.raw`This regular expression has two repeats in a row that can match the same characters, such as \d*\d* or .*.*, which can take too long on one line. Put a required character between them, bound one such as {0,20}, or run rg with bash.`
		: undefined
}

/** The directories the file tools and the machine both see; anywhere else, only bash reaches the machine. */
const SHARED_FILE_ROOTS = [
	WORKING_DIRECTORY,
	SESSION_OUTPUTS_PATH,
	FILE_MOUNT_ROOT,
	SKILL_MOUNT_ROOT,
	ARTIFACT_MOUNT_ROOT,
	MEMORY_MOUNT_ROOT,
] as const

const FILE_TOOLS = new Set(["read", "write", "edit", "delete", "ls", "find", "grep"])
const LISTING_TOOLS = new Set(["ls", "find", "grep"])

const canonicalPath = (path: string): string | undefined => {
	if (!path.startsWith("/")) {
		return undefined
	}
	const parts: Array<string> = []
	for (const part of path.split("/")) {
		if (part === "..") {
			if (parts.pop() === undefined) {
				return undefined
			}
		} else if (part !== "" && part !== ".") {
			parts.push(part)
		}
	}
	return `/${parts.join("/")}`
}

const within = (path: string, root: string) =>
	root === "/" || path === root || path.startsWith(`${root}/`)

const filePathOf = (call: WorkspaceToolCall): string | undefined => {
	const given =
		FILE_TOOLS.has(call.name) && Predicate.isObject(call.arguments)
			? call.arguments["path"]
			: undefined
	return typeof given === "string"
		? canonicalPath(given.startsWith("/") ? given : `${WORKING_DIRECTORY}/${given}`)
		: undefined
}

/**
 * Why a file tool's path is refused, or undefined when it may run: the file tools work only where
 * the machine sees the same files. A listing may also start above those directories, such as /mnt.
 */
export const filePathRefusal = (
	call: WorkspaceToolCall,
	hostFolders: ReadonlyArray<string> = [],
): string | undefined => {
	const path = filePathOf(call)
	const roots = [...SHARED_FILE_ROOTS, ...hostFolders]
	if (
		path === undefined ||
		roots.some((root) => within(path, root)) ||
		(LISTING_TOOLS.has(call.name) && SHARED_FILE_ROOTS.some((root) => within(root, path)))
	) {
		return undefined
	}
	return `${String(Predicate.isObject(call.arguments) ? call.arguments["path"] : path)} is outside the directories the file tools share with the machine (${roots.join(", ")}). Use bash for other paths on the machine.`
}

/** Whether a file tool's path is in a folder only the machine has. */
export const inHostFolder = (
	call: WorkspaceToolCall,
	hostFolders: ReadonlyArray<string>,
): boolean => {
	const path = filePathOf(call)
	return path !== undefined && hostFolders.some((root) => within(path, root))
}

/** A grep matches its query as written unless the call asks for a regular expression. */
export const asLiteral = (call: WorkspaceToolCall): WorkspaceToolCall =>
	call.name === "grep" && Predicate.isObject(call.arguments)
		? { ...call, arguments: { ...call.arguments, regex: call.arguments["regex"] === true } }
		: call

const GREP_DESCRIPTION =
	"Search workspace text for a string, matched as written, or for a JavaScript regular expression with regex: true. Results include paths and line numbers and can include surrounding lines. For a large tree once the machine has started, run rg with bash."
const GREP_QUERY =
	"Text to search for, matched as written; with regex: true, a JavaScript regular expression."
const GREP_REGEX = {
	type: "boolean",
	description: "Read query as a JavaScript regular expression. False by default.",
}

const asDeclared = (tool: WorkspaceTool): WorkspaceTool => {
	if (tool.name !== "grep") {
		return tool
	}
	const properties = Object.entries(tool.parameters.properties ?? {}).map(
		([name, schema]): [string, unknown] => [
			name,
			name === "query"
				? { type: "string", description: GREP_QUERY }
				: name === "regex"
					? GREP_REGEX
					: schema,
		],
	)
	return {
		...tool,
		description: GREP_DESCRIPTION,
		parameters: { ...tool.parameters, properties: Object.fromEntries(properties) },
	}
}

export const workspaceToolDeclarations = async (): Promise<ReadonlyArray<WorkspaceTool>> => {
	const { createPiTools } = await import("@cloudflare/computer/tools/pi-ai")
	return [
		...createPiTools({ ...WORKSPACE_TOOL_OPTIONS, workspace: DECLARATIONS_ONLY }).tools.map(
			asDeclared,
		),
		BASH_TOOL,
		...(await import("./ProcessTools.ts")).PROCESS_TOOL_DECLARATIONS,
		COPY_FILE_TOOL,
		ARTIFACT_TOOL,
		HISTORY_TOOL,
		DIFF_TOOL,
		RESTORE_TOOL,
		CHANNEL_MESSAGE_TOOL,
		CONNECTION_REQUEST_TOOL,
		...(await import("./SubagentTools.ts")).SUBAGENT_SESSION_TOOL_DECLARATIONS,
	]
}

export const workspaceExtension = (
	tools: ReadonlyArray<WorkspaceTool>,
	run: Parameters<typeof piWorkspaceExtension>[2],
): ReturnType<typeof piWorkspaceExtension> => piWorkspaceExtension(tools, WORKSPACE_PROMPT, run)

/**
 * Runs a command, then writes its memory changes back. A failed write-back follows the command's
 * own output instead of replacing it, so what the command printed is never lost.
 */
export const commandThenMemory = async (
	command: () => Promise<WorkspaceToolResult>,
	writeBack: (result: WorkspaceToolResult) => Promise<WorkspaceToolResult>,
	signal: AbortSignal,
): Promise<WorkspaceToolResult> => {
	const result = await command()
	try {
		return await writeBack(result)
	} catch (error) {
		if (signal.aborted) {
			throw error
		}
		const unsaved = error instanceof Error ? error.message : String(error)
		return { ...result, content: [...result.content, { type: "text", text: `\n${unsaved}` }] }
	}
}
