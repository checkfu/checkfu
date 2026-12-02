import * as Effect from "effect/Effect"
import * as Semaphore from "effect/Semaphore"
import { renderToolSample } from "@earendil-works/pi-codemode/declarations"
import { Workspace, isWorkspaceError } from "@cloudflare/computer"
import type { WorkspaceRuntimeLoader, WorkspaceRuntimeValue } from "@cloudflare/computer"
import { CodemodeBackend } from "@cloudflare/computer/backends/codemode"
import type { DurableObjectState } from "@alchemy.run/cloudflare"
import { parseCodemodeSource } from "@earendil-works/pi-codemode/source"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { SCRIPT_DEADLINE, SCRIPT_LIMITS } from "../Pi/PiCodemode.ts"
import { toolParameters } from "../Workspace/WorkspaceTools.ts"
import type { WorkspaceTool, WorkspaceToolCall } from "../Workspace/WorkspaceTools.ts"
import { modelToolText } from "./HarnessTools.ts"
import type { HarnessToolHost } from "./HarnessTools.ts"
import type { HarnessTurnRequest } from "./TurnContract.ts"
import { toolError } from "./ToolActions.ts"
import type { makeHarnessToolActions } from "./ToolActions.ts"

const Input = Schema.Struct({ code: Schema.String })
const decodeInput = Schema.decodeUnknownOption(Input)
const Search = Schema.Struct({
	query: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
	limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 32 }))),
})
const decodeSearch = Schema.decodeUnknownOption(Search)
const isObject = Schema.is(Schema.JsonObject)
const declaration: WorkspaceTool = {
	name: "codemode",
	description:
		"Run JavaScript that chains Checkfu workspace tools and tools allowed without approval. " +
		'Provide an async function body as code. Call tools.<name>(args) or tools["name"](args), ' +
		"use ALL_TOOLS or searchTools(query) to locate tools and describeTool(name) for a schema, and use text(value) " +
		"or return a value to report the result. Use store(key, value) and load(key) to keep JSON values. " +
		"Use the admitted workspace tools to access Session files. The script has no direct network access.",
	parameters: toolParameters(Input),
}

const searchDeclaration: WorkspaceTool = {
	name: "tool_search",
	description: "Find an available MCP tool or OpenAPI operation by its name or purpose.",
	parameters: toolParameters(Search),
}

type ScriptTools = ReadonlyArray<WorkspaceTool>
type Storage = DurableObjectState["Service"]["raw"]["storage"]

interface Config {
	readonly host: HarnessToolHost & {
		readonly listAutomaticallyAllowed: HarnessToolHost["list"]
		readonly listConnectors: HarnessToolHost["list"]
	}
	readonly actions: Pick<ReturnType<typeof makeHarnessToolActions>, "invoke" | "ownsResumableCall">
	readonly readRequest: (operationId: string) => HarnessTurnRequest | undefined
	readonly storage: Storage
	readonly loader: () => WorkspaceRuntimeLoader
}

export const CODEMODE_LOADER = "CODEMODE_LOADER"
const scriptStoreKey = "harness-codemode-store"

const isWorkspaceLoader = (value: unknown): value is WorkspaceRuntimeLoader =>
	typeof value === "object" && value !== null && "load" in value && typeof value.load === "function"

export const workspaceScriptLoader = (env: unknown): WorkspaceRuntimeLoader => {
	if (typeof env === "object" && env !== null && CODEMODE_LOADER in env) {
		const binding = env[CODEMODE_LOADER]
		if (isWorkspaceLoader(binding)) {
			return binding
		}
	}
	throw new Error("The Code Mode Worker Loader is unavailable.")
}

const describeTool = (tool: WorkspaceTool) =>
	renderToolSample({ ...tool, inputSchema: tool.parameters }, { inputMaxChars: 2000 })

const searchTools = (available: ScriptTools, query: string, limit: number) => {
	const words = query.trim().toLowerCase().split(/\s+/u)
	return available
		.filter(({ name, description }) => {
			const text = `${name} ${description}`.toLowerCase()
			return words.every((word) => text.includes(word))
		})
		.slice(0, limit)
}

const codeModule = (source: string) => `
import { invoke } from "codemode:checkfu";
export default async (input) => {
	const tools = Object.fromEntries(input.tools.map(({ name }) => [name, (args = {}) => invoke(name, args)]));
	const ALL_TOOLS = input.tools.map(({ name, description }) => ({ name, description }));
	const describeTool = (name) => input.tools.find((tool) => tool.name === name)?.signature;
	const searchTools = (query) => {
		const words = String(query).trim().toLowerCase().split(/\\s+/u);
		return ALL_TOOLS.filter(({ name, description }) => {
			const haystack = name.toLowerCase() + " " + description.toLowerCase();
			return words.every((word) => haystack.includes(word));
		}).slice(0, 8);
	};
	const saved = new Map(Object.entries(input.store));
	const load = (key) => saved.get(key);
	const store = (key, value) => value === undefined ? saved.delete(key) : saved.set(key, value);
	const text = (value) => console.log(value);
	const value = await (async () => {
${source}
	})();
	return { value: value ?? null, store: Object.fromEntries(saved) };
};
`

const ScriptResult = Schema.Struct({ value: Schema.Json, store: Schema.JsonObject })
const decodeScriptResult = Schema.decodeUnknownOption(ScriptResult)

const codeMode = (options: Config) => {
	const { host, storage } = options
	let runtime: Workspace["runtime"] | undefined
	const getRuntime = () =>
		(runtime ??= new Workspace({
			storage,
			backends: [
				new CodemodeBackend({
					loader: options.loader(),
					root: "/script",
					access: "read",
					onInterrupt: "replay",
					globalOutbound: null,
					defaultTimeoutMs: SCRIPT_DEADLINE.defaultMs,
					maxTimeoutMs: SCRIPT_DEADLINE.maxMs,
					maxResultBytes: SCRIPT_LIMITS.resultBytes,
					maxCapabilityCalls: SCRIPT_LIMITS.toolCalls,
					maxCapabilityRequestBytes: SCRIPT_LIMITS.callArgumentBytes,
					modules: {
						"codemode:checkfu": {
							invoke: async ([name, args], { callId, execution, signal }) => {
								const operation = execution.metadata["operation"]
								const taskId = Number(execution.metadata["taskId"])
								const admitted =
									operation === undefined ? undefined : options.readRequest(operation)
								if (
									!admitted ||
									!Number.isSafeInteger(taskId) ||
									!options.actions.ownsResumableCall(admitted, taskId) ||
									typeof name !== "string" ||
									!isObject(args)
								) {
									throw new Error("This invocation cannot call a Session tool.")
								}
								const allowed = await host.listAutomaticallyAllowed(admitted, signal)
								if (!allowed.some((tool) => tool.name === name)) {
									throw new Error("Scripts can only call tools allowed without approval.")
								}
								const result = await host.call(
									admitted,
									{ id: `codemode:${callId}`, name, arguments: args },
									signal,
									"private",
								)
								if (result.kind === "paused") {
									throw new Error("Scripts can only call tools allowed without approval.")
								}
								const text = modelToolText(result.result, result.truncated)
								if (result.result.isError) {
									throw new Error(text)
								}
								return text
							},
						},
					},
				}),
			],
		}).runtime)

	return async (
		request: HarnessTurnRequest,
		arguments_: WorkspaceToolCall["arguments"],
		signal: AbortSignal,
		taskId: number,
	) => {
		const input = decodeInput(arguments_)
		if (Option.isNone(input)) {
			return toolError("The script must supply its JavaScript as code.")
		}
		let parsed: ReturnType<typeof parseCodemodeSource>
		try {
			parsed = parseCodemodeSource(input.value.code)
		} catch {
			return toolError("Invalid script options.")
		}
		const runtime = getRuntime()
		const id = `script-${request.turn}-${taskId}`
		const handle = await runtime.getExec(id, { encoding: "utf8" }).catch(async (error: unknown) => {
			if (!isWorkspaceError(error) || error.code !== "ENOENT") {
				throw error
			}
			const offered = await host.listAutomaticallyAllowed(request, signal)
			signal.throwIfAborted()
			const value: WorkspaceRuntimeValue = {
				tools: offered.map((tool) => ({
					name: tool.name,
					description: tool.description,
					signature: describeTool(tool),
				})),
				store: storage.kv.get<Record<string, WorkspaceRuntimeValue>>(scriptStoreKey) ?? {},
			}
			return runtime.exec(codeModule(parsed.code), {
				id,
				input: value,
				encoding: "utf8",
				timeoutMs: Math.min(
					parsed.options.timeoutMs ?? SCRIPT_DEADLINE.defaultMs,
					SCRIPT_DEADLINE.maxMs,
				),
				metadata: { operation: request.operationId, taskId: String(taskId) },
			})
		})
		const stop = () => {
			void handle.kill().catch(() => undefined)
		}
		signal.addEventListener("abort", stop, { once: true })
		if (signal.aborted) {
			stop()
		}
		try {
			const result = await handle.result()
			signal.throwIfAborted()
			const value = decodeScriptResult(result.value)
			if (result.exitCode !== 0 || Option.isNone(value)) {
				return toolError(result.stderr || result.stdout || "The script could not complete.")
			}
			const encodedStore = new TextEncoder().encode(JSON.stringify(value.value.store))
			if (encodedStore.length > SCRIPT_LIMITS.storeBytes) {
				return toolError("The script’s saved values exceed the storage limit.")
			}
			storage.kv.put(scriptStoreKey, value.value.store)
			const text = [
				result.stdout,
				result.stderr,
				value.value.value === null
					? ""
					: typeof value.value.value === "string"
						? value.value.value
						: JSON.stringify(value.value.value),
			]
				.filter((part) => part !== "")
				.join("\n")
			return { content: [{ type: "text" as const, text }], isError: false }
		} finally {
			signal.removeEventListener("abort", stop)
			handle[Symbol.dispose]()
		}
	}
}

const executeSearch = async (
	host: Config["host"],
	request: HarnessTurnRequest,
	arguments_: WorkspaceToolCall["arguments"],
	signal: AbortSignal,
) => {
	const input = decodeSearch(arguments_)
	if (Option.isNone(input) || input.value.query.trim() === "") {
		return toolError("Provide a nonempty tool search query.")
	}
	const available = await host.listConnectors(request, signal)
	signal.throwIfAborted()
	const matches = searchTools(available, input.value.query, input.value.limit ?? 8)
	const text =
		matches.length === 0 ? "No matching tools found." : matches.map(describeTool).join("\n")
	return { content: [{ type: "text" as const, text }], isError: false }
}

export const withHarnessCodeMode = (options: Config): HarnessToolHost => {
	const { host, actions } = options
	const execute = codeMode(options)
	const scripts = Semaphore.makeUnsafe(1)
	return {
		list: async (request, signal) => {
			const available = await host.list(request, signal)
			const connectors = await host.listConnectors(request, signal)
			return connectors.length === 0
				? [...available, declaration]
				: [...available, declaration, searchDeclaration]
		},
		call: (request, call, signal) => {
			if (call.name === searchDeclaration.name) {
				return actions.invoke(
					request,
					call,
					{
						name: searchDeclaration.name,
						server: "",
						awaits: null,
						execute: (arguments_, active) => executeSearch(host, request, arguments_, active),
					},
					signal,
				)
			}
			if (call.name !== declaration.name) {
				return host.call(request, call, signal)
			}
			return actions.invoke(
				request,
				call,
				{
					name: declaration.name,
					server: "",
					awaits: null,
					resumable: true,
					workspace: true,
					execute: (arguments_, active, id) =>
						Effect.runPromise(
							scripts.withPermit(
								Effect.promise((signal) => execute(request, arguments_, signal, id)),
							),
							{ signal: active },
						),
				},
				signal,
			)
		},
	}
}
