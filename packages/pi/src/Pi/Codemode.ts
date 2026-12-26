import type {
	CodemodeHostCall,
	CodemodeResult,
	CodemodeRunOptions,
	CodemodeSandboxBase,
} from "@earendil-works/pi-codemode/portable"
import { LiveDoc, NestedCallDoc, ToolTask, defineExtension, hook } from "@earendil-works/pi-durable"
import type {
	Extension,
	HookApi,
	NestedCallState,
	ToolExecutionResult,
} from "@earendil-works/pi-durable"
import { ExecutionError, FileError } from "@earendil-works/pi-durable/env"
import type { ExecutionEnv, Result } from "@earendil-works/pi-durable/env"
import type * as CodemodeSource from "@earendil-works/pi-codemode/source"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"
import { SCRIPT_DEADLINE, SCRIPT_LIMITS } from "../Workspace/CodeModeLimits.ts"
import type { ScriptDeadline, ScriptLimits } from "../Workspace/CodeModeLimits.ts"
import { machineTimeIn, totalMachineTime, withMachineTime } from "../Workspace/PiWorkspace.ts"
import { MCP_UNCONFIRMED_KEY } from "./PiMcpTypes.ts"

const IMAGE_LABEL_BYTES = 512

const serializedBytes = (value: unknown): number =>
	new TextEncoder().encode(JSON.stringify(value) ?? "").length

/** Subset of codemode source parser exports needed to clamp script options. */
type ScriptSource = Pick<typeof CodemodeSource, "parseCodemodeSource" | "CODEMODE_OPTIONS_PREFIX">

/** Rewrites a script header when requested timeout or output tokens exceed limits. */
const clampScriptOptions = (
	{ parseCodemodeSource, CODEMODE_OPTIONS_PREFIX }: ScriptSource,
	source: string,
	deadline: ScriptDeadline = SCRIPT_DEADLINE,
	maxOutputTokens: number = SCRIPT_LIMITS.maxOutputTokens,
): string | undefined => {
	let parsed: ReturnType<ScriptSource["parseCodemodeSource"]>
	try {
		parsed = parseCodemodeSource(source)
	} catch {
		return undefined
	}
	const asked = parsed.options
	const tokens =
		asked.maxOutputTokens === undefined
			? undefined
			: Math.min(asked.maxOutputTokens, maxOutputTokens)
	const timeout = Math.min(asked.timeoutMs ?? deadline.defaultMs, deadline.maxMs)
	if (tokens === asked.maxOutputTokens && timeout === asked.timeoutMs) {
		return undefined
	}
	const line = `${CODEMODE_OPTIONS_PREFIX} ${JSON.stringify({
		...(tokens === undefined ? {} : { max_output_tokens: tokens }),
		timeout_ms: timeout,
	})}`
	return parsed.code === source ? `${line}\n${source}` : `${line}${parsed.code}`
}

const callName = (call: CodemodeHostCall): string =>
	call.target === "tool" ? `tools.${call.name}` : `${call.name}()`

const callLimits = (limits: ScriptLimits) => {
	let argumentBytes = 0
	let toolCalls = 0
	let globalCalls = 0
	return (call: CodemodeHostCall): string | undefined => {
		const bytes = serializedBytes(call.args ?? {})
		const name = callName(call)
		if (bytes > limits.callArgumentBytes) {
			return `${name} passed ${bytes} bytes of arguments, and one call may pass at most ${limits.callArgumentBytes}. Pass less at a time.`
		}
		if (argumentBytes + bytes > limits.argumentBytes) {
			return `${name} would bring the script's arguments past ${limits.argumentBytes} bytes. Do the rest in another script.`
		}
		if (call.target === "tool" && toolCalls >= limits.toolCalls) {
			return `${name} went past the ${limits.toolCalls} tool calls one script may make. Do the rest in another script.`
		}
		if (call.target === "global" && globalCalls >= limits.globalCalls) {
			return `${name} went past the ${limits.globalCalls} calls to globals one script may make. Do the rest in another script.`
		}
		argumentBytes += bytes
		toolCalls += call.target === "tool" ? 1 : 0
		globalCalls += call.target === "global" ? 1 : 0
		return undefined
	}
}

const failed = (result: CodemodeResult, name: string, message: string): CodemodeResult => ({
	ok: false,
	error: { kind: "script", name, message },
	output: [],
	calls: result.calls,
	...(result.during === undefined ? {} : { during: result.during }),
})

const stringLength = (value: unknown): number =>
	typeof value === "string" ? value.length : (JSON.stringify(value) ?? "").length

const resultBytes = (result: CodemodeResult, budget: number) => {
	const chars =
		result.output.reduce(
			(total, item) => total + (item.type === "text" ? item.text.length : item.data.length),
			0,
		) +
		(result.ok
			? stringLength(result.value) + stringLength(result.storeWrites)
			: result.error.message.length +
				(result.error.name?.length ?? 0) +
				(result.error.stack?.length ?? 0))
	if (chars > budget) {
		return { bytes: chars, atLeast: true }
	}
	const images = result.output.filter((item) => item.type === "image").length
	return { bytes: serializedBytes(result) + images * IMAGE_LABEL_BYTES, atLeast: false }
}

const boundStore = (
	result: CodemodeResult,
	store: CodemodeRunOptions["store"],
	budget: number,
): CodemodeResult => {
	if (
		!result.ok ||
		(Object.keys(result.storeWrites.set).length === 0 && result.storeWrites.delete.length === 0)
	) {
		return result
	}
	const before = store ?? {}
	const deleted = new Set(result.storeWrites.delete)
	const bytes = serializedBytes({
		...Object.fromEntries(Object.entries(before).filter(([key]) => !deleted.has(key))),
		...result.storeWrites.set,
	})
	return bytes <= budget || bytes <= serializedBytes(before)
		? result
		: {
				ok: false,
				error: {
					kind: "script",
					name: "StoreLimitError",
					message: `The script's store() writes were not kept: the store would hold ${bytes} bytes, more than the ${budget} it keeps. Store less, or delete keys you no longer need.`,
				},
				output: result.output,
				calls: result.calls,
				...(result.during === undefined ? {} : { during: result.during }),
			}
}

const oneTypo = (typed: string, name: string): boolean => {
	if (Math.abs(typed.length - name.length) > 1 || typed === name) {
		return false
	}
	let i = 0
	while (typed[i] === name[i]) {
		i++
	}
	if (name.length !== typed.length) {
		return name.length > typed.length
			? name.slice(i + 1) === typed.slice(i)
			: typed.slice(i + 1) === name.slice(i)
	}
	return (
		typed.slice(i + 1) === name.slice(i + 1) ||
		(typed[i] === name[i + 1] &&
			typed[i + 1] === name[i] &&
			typed.slice(i + 2) === name.slice(i + 2))
	)
}

const suggestTool = (
	result: CodemodeResult,
	tools: CodemodeRunOptions["tools"],
): CodemodeResult => {
	if (result.ok || result.error.kind !== "script" || result.error.name !== "TypeError") {
		return result
	}
	const { message, stack } = result.error
	const typed = /^tools\.([\w$]+) does not exist\. (?:Available:|await api\(|ALL_TOOLS)/u.exec(
		message,
	)?.[1]
	if (typed === undefined) {
		return result
	}
	const name = tools
		?.map((tool) => tool.jsName ?? tool.name)
		.find((candidate) => oneTypo(typed, candidate))
	if (name === undefined) {
		return result
	}
	const hint = `tools.${typed} does not exist. Did you mean tools.${name}?`
	return {
		...result,
		error: {
			...result.error,
			message: hint,
			...(stack === undefined ? {} : { stack: stack.replace(message, () => hint) }),
		},
	}
}

// The sandbox counts the timeout header clampScriptOptions inserts as a line of source.
const submittedLines = (
	result: ToolExecutionResult,
	code: unknown,
	source: ScriptSource,
): ToolExecutionResult | undefined => {
	if (
		!result.isError ||
		!result.output ||
		typeof code !== "string" ||
		code.trimStart().startsWith(source.CODEMODE_OPTIONS_PREFIX)
	) {
		return undefined
	}
	return {
		...result,
		output: result.output.map((block) =>
			block.type === "text" && block.text.startsWith("Script error:")
				? {
						...block,
						text: block.text.replaceAll(
							/^(\s+at [^\n]*?codemode\.js:)(\d+):/gmu,
							(_, frame: string, line: string) => `${frame}${Math.max(1, Number(line) - 1)}:`,
						),
					}
				: block,
		),
	}
}

/** Wraps a codemode sandbox to enforce per-script call, argument, result, and store limits. */
export const withScriptBounds = <Sandbox extends CodemodeSandboxBase>(
	sandbox: Sandbox,
	limits: ScriptLimits = SCRIPT_LIMITS,
): Sandbox => {
	const start = sandbox.start.bind(sandbox)
	sandbox.start = (code, options) => {
		const check = callLimits(limits)
		const stop = new AbortController()
		let breach: string | undefined
		const signal =
			options.signal === undefined ? stop.signal : AbortSignal.any([options.signal, stop.signal])
		const run = start(code, {
			...options,
			signal,
			onCall: (call) => {
				if (breach !== undefined) {
					return
				}
				breach = check(call)
				if (breach === undefined) {
					options.onCall(call)
				} else {
					stop.abort(new Error(breach))
				}
			},
		})
		const result = run.result.then((done) => {
			if (breach !== undefined && options.signal?.aborted !== true) {
				return failed(done, "CallLimitError", `The script was stopped: ${breach}`)
			}
			const { bytes, atLeast } = resultBytes(done, limits.resultBytes)
			if (bytes > limits.resultBytes) {
				return failed(
					done,
					"ResultTooLarge",
					`The script's result was ${atLeast ? "at least " : ""}${bytes} bytes; the limit is ${limits.resultBytes}. Write large output to a file in /workspace with the file tools and return its path.`,
				)
			}
			return boundStore(suggestTool(done, options.tools), options.store, limits.storeBytes)
		})
		return {
			get finished() {
				return run.finished
			},
			deliver: (seq, delivered, id, outcome) => run.deliver(seq, delivered, id, outcome),
			result,
		}
	}
	return sandbox
}

const SCRIPT_CUT = {
	severity: "warn",
	code: "truncated",
	message: "Output truncated: the script's full output was saved to a file.",
} as const

const decodeOutputPath = Schema.decodeUnknownOption(
	Schema.Struct({ fullOutputPath: Schema.String }),
)

const markSavedOutput = (result: ToolExecutionResult): ToolExecutionResult | undefined => {
	const diagnostics = result.diagnostics ?? []
	return Option.isSome(decodeOutputPath(result.details)) &&
		!diagnostics.some((diagnostic) => diagnostic.code === "truncated")
		? { ...result, diagnostics: [...diagnostics, SCRIPT_CUT] }
		: undefined
}

const decodeScriptCalls = Schema.decodeUnknownOption(
	Schema.Struct({
		calls: Schema.Array(Schema.Struct({ id: Schema.Int, status: Schema.optional(Schema.String) })),
	}),
)

/**
 * Adds the machine time of the script's tool calls to its result. The script's result lists its calls but not their
 * details, so each one's stored result is read under the key code mode makes it with (`c<call id>`); the stored
 * results survive a restart, so the total does too.
 */
const withScriptMachineTime = async (
	result: ToolExecutionResult,
	api: HookApi,
	context: Parameters<HookApi["readSignal"]>[2],
): Promise<ToolExecutionResult | undefined> => {
	const calls = Option.match(decodeScriptCalls(result.details), {
		onNone: () => [],
		onSome: ({ calls }) => calls,
	})
	const nested = await Promise.all(
		calls.map(({ id }) => api.snapshot(NestedCallDoc, api.taskId, `c${id}`, context)),
	)
	const machine = totalMachineTime(
		nested.flatMap((call) => {
			const time = machineTimeIn(call?.result?.details)
			return time === undefined ? [] : [time]
		}),
	)
	return machine === undefined
		? undefined
		: { ...result, details: withMachineTime(result.details, machine) }
}

const CALL_ARGUMENT_CHARS = 200

/** Pi Durable's codes for a call that was stopped after it may have begun. */
const UNKNOWN_OUTCOME_CODES: ReadonlySet<string | undefined> = new Set([
	"interrupted",
	"aborted",
	"restart_limit",
])

const storedOutcome = (
	result: NestedCallState["result"],
): "finished" | "failed" | "outcome unknown" =>
	result === undefined ||
	result.diagnostics.some(({ code }) => UNKNOWN_OUTCOME_CODES.has(code)) ||
	(Predicate.hasProperty(result.details, MCP_UNCONFIRMED_KEY) &&
		result.details[MCP_UNCONFIRMED_KEY] === true)
		? "outcome unknown"
		: result.isError
			? "failed"
			: "finished"

/**
 * Names the calls of a script that Pi Durable ended without resuming it. Such a result says why the script cannot go
 * on but leaves out, or lists as cancelled, calls an earlier attempt made, so the model could make them again. A
 * script stopped with its turn is left alone: that turn is in no later request.
 */
const withCutCallsNamed = async (
	result: ToolExecutionResult,
	api: HookApi,
	context: Parameters<HookApi["readSignal"]>[2],
): Promise<ToolExecutionResult | undefined> => {
	if (result.isError !== true || result.diagnostics?.some(({ code }) => code === "aborted")) {
		return undefined
	}
	const listed = Option.getOrUndefined(decodeScriptCalls(result.details))?.calls ?? []
	const live = await api.snapshot(LiveDoc, api.conversationId, context)
	const made = await Promise.all(
		(live?.nestedTools ?? [])
			.filter(({ parentTaskId }) => parentTaskId === api.taskId)
			.map(async ({ callId, parentCallId, name, arguments: args }) => {
				const key = callId.slice(parentCallId.length + 1)
				const stored = await api.snapshot(NestedCallDoc, api.taskId, key, context)
				const input = JSON.stringify(args)
				return {
					row: listed.find(({ id }) => key === `c${id}`),
					stored: stored?.result,
					line: `- ${storedOutcome(stored?.result)}: ${name}(${
						input.length > CALL_ARGUMENT_CHARS ? `${input.slice(0, CALL_ARGUMENT_CHARS)}...` : input
					})`,
				}
			}),
	)
	const leftOut = made.some(
		({ row, stored }) => row === undefined || (row.status === "cancelled" && stored !== undefined),
	)
	return leftOut
		? {
				...result,
				output: [
					...(result.output ?? []),
					{
						type: "text",
						text: [
							"The script had already made these tool calls, and what they did was not undone:",
							...made.map(({ line }) => line),
							"Do not repeat a finished call that changes or costs something. A call whose outcome is unknown may have taken effect: check before you make it again.",
						].join("\n"),
					},
				],
			}
		: undefined
}

interface ScriptSurfaceOptions {
	/** Read at each script, so a script gets what is left of its turn. */
	readonly deadline?: ScriptDeadline | (() => ScriptDeadline)
	readonly limits?: ScriptLimits
}

const scriptOptionsExtension = (
	codemodeTool: string,
	source: ScriptSource,
	{ deadline = SCRIPT_DEADLINE, limits = SCRIPT_LIMITS }: ScriptSurfaceOptions,
): Extension =>
	defineExtension({
		name: "checkfu.script-options",
		hooks: [
			hook(ToolTask, {
				beforeTool: (call) => {
					if (call.parent !== undefined || call.name !== codemodeTool) {
						return undefined
					}
					const code = call.arguments["code"]
					const clamped =
						typeof code === "string"
							? clampScriptOptions(
									source,
									code,
									typeof deadline === "function" ? deadline() : deadline,
									limits.maxOutputTokens,
								)
							: undefined
					return clamped === undefined
						? undefined
						: { arguments: { ...call.arguments, code: clamped } }
				},
				afterTool: async (call, result, api, context) => {
					if (call.parent !== undefined || call.name !== codemodeTool) {
						return undefined
					}
					const lines = submittedLines(result, call.arguments["code"], source)
					const saved = markSavedOutput(lines ?? result) ?? lines
					const marked = (await withCutCallsNamed(saved ?? result, api, context)) ?? saved
					return (await withScriptMachineTime(marked ?? result, api, context)) ?? marked
				},
			}),
		],
	})

/** Callback writing a script output file into the session workspace, returning an error message on failure. */
export type WorkspaceWrite = (
	path: string,
	content: string | Uint8Array,
	signal: AbortSignal | undefined,
) => Promise<string | undefined>

const refused = (): Promise<Result<never, FileError>> =>
	Promise.resolve({
		ok: false,
		error: new FileError("not_supported", "Scripts can only save their output."),
	})

/** Working directory and output folder where script results may be written. */
export interface ScriptOutputLocation {
	readonly cwd: string
	readonly directory: string
}

/** Builds a write-only execution environment restricting scripts to saving output files. */
export const scriptOutputEnv = (
	output: ScriptOutputLocation | undefined,
	write: WorkspaceWrite,
): ExecutionEnv => ({
	id: "host-workspace",
	cwd: output?.cwd ?? "/",
	createTempDir: (prefix) =>
		output === undefined
			? refused()
			: Promise.resolve({
					ok: true,
					value: `${output.directory}/${prefix ?? "script-"}${crypto.randomUUID()}`,
				}),
	writeFile: async (path, content, context) => {
		if (output === undefined) {
			return refused()
		}
		if (context.abortSignal?.aborted) {
			return {
				ok: false,
				error: new FileError("unknown", "The script invocation has ended.", path),
			}
		}
		const message = await write(path, content, context.abortSignal).catch((error: unknown) =>
			error instanceof Error ? error.message : String(error),
		)
		return message === undefined
			? { ok: true, value: undefined }
			: { ok: false, error: new FileError("unknown", message, path) }
	},
	absolutePath: refused,
	joinPath: refused,
	readTextFile: refused,
	openTextLineReader: refused,
	readTextLines: refused,
	readBinaryFile: refused,
	openBinaryReader: refused,
	appendFile: refused,
	truncateFile: refused,
	flushFile: refused,
	flushDir: refused,
	renameFile: refused,
	fileInfo: refused,
	listDir: refused,
	openDirReader: refused,
	watch: refused,
	canonicalPath: refused,
	exists: refused,
	createDir: refused,
	remove: refused,
	createTempFile: refused,
	exec: () =>
		Promise.resolve({
			ok: false,
			error: new ExecutionError("shell_unavailable", "Scripts have no shell."),
		}),
	cleanup: () => Promise.resolve(),
})

/** Factory assembling the codemode, tool-search, and user extensions for a session. */
export type ToolSurface = (
	sandbox: CodemodeSandboxBase,
	extensions: ReadonlyArray<Extension>,
	options?: ScriptSurfaceOptions,
) => ReadonlyArray<Extension>

/** The answer to a model call of a deferred tool that tool_search has not loaded yet. */
const notLoadedText = (name: string) =>
	`${name} is not loaded yet. Call tool_search with words from its name or description to load it, then call it again.`

/** Tells a model that calls a deferred tool by name before loading it to load it with tool_search. */
const deferredCallsExtension = (deferred: ReadonlySet<string>): Extension =>
	defineExtension({
		name: "checkfu.deferred-calls",
		hooks: [
			hook(ToolTask, {
				afterTool: (call, result) =>
					call.parent === undefined &&
					deferred.has(call.name) &&
					(result.diagnostics ?? []).some(({ code }) => code === "tool_unavailable")
						? { ...result, output: [{ type: "text", text: notLoadedText(call.name) }] }
						: undefined,
			}),
		],
	})

/** Dynamically loads the codemode and tool-search extensions and returns a `ToolSurface` builder. */
export const loadToolSurface = async (): Promise<ToolSurface> => {
	const [codemode, { createToolSearchExtension }, source] = await Promise.all([
		import("@earendil-works/pi-durable/codemode"),
		import("@earendil-works/pi-durable/tool-search"),
		import("@earendil-works/pi-codemode/source"),
	])
	return (sandbox, extensions, options = {}) => {
		const created = codemode.createCodemodeExtension({ sandbox, models: false })
		const deferred = new Set(
			extensions.flatMap((extension) =>
				(extension.tools ?? []).flatMap((tool) => (tool.deferred === true ? [tool.name] : [])),
			),
		)
		const search =
			deferred.size > 0 ? [createToolSearchExtension(), deferredCallsExtension(deferred)] : []
		return [
			scriptOptionsExtension(codemode.CODEMODE_TOOL_NAME, source, options),
			...extensions,
			{
				...created,
				tools: (created.tools ?? []).map((tool) =>
					tool.name === codemode.CODEMODE_TOOL_NAME
						? { ...tool, executionMode: "sequential" as const }
						: tool,
				),
			},
			...search,
		]
	}
}
