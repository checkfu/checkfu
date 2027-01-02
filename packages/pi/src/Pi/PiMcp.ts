import type { AgentTool, McpServerBinding } from "../Protocol/Connectors.ts"
import { truncateText } from "../Protocol/TextBounds.ts"
import { ToolAuthorization } from "../Protocol/ToolAuthorization.ts"
import { isJsonValue } from "@earendil-works/chord/json"
import { renderToolSample } from "@earendil-works/pi-codemode/declarations"
import type { Extension, ToolRegistration } from "@earendil-works/pi-durable"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { prepareMcpToolResult, publishedMcpResult } from "../Harness/McpToolResult.ts"
import type { ToolResultFile } from "../Workspace/ToolResultFiles.ts"
import {
	MAX_TOOL_LIST_BYTES,
	MCP_PUBLISHED_KEY,
	MCP_UNCONFIRMED_KEY,
	McpInputRequests as McpInputRequestsSchema,
	McpToolDescriptors,
	MCP_IDEMPOTENT_RETRY,
	mcpFailureText,
	toolDisplay,
} from "./PiMcpTypes.ts"
import type {
	CallerApproval,
	McpCallOutcome,
	McpContinuation,
	McpFailureKind,
	McpInputRequests,
	McpListOutcome,
	McpToolDescriptor,
} from "./PiMcpTypes.ts"
import { MCP_AUTHENTICATION_FAILED, MCP_CONNECTION_FAILED } from "../Harness/TurnContract.ts"
import type { McpServerErrorType } from "../Harness/TurnContract.ts"
import {
	ACTION_MEMO,
	actionAuthorization,
	fitsAParkedCall,
	mcpIdempotent,
	mcpPermission,
	parkForResult,
	parkedCallResult,
} from "./PiActions.ts"
import type { Permission } from "./PiActions.ts"
import type { PermissionSource, PermissionRule } from "../Protocol/SessionFields.ts"
import { assignToolNames } from "./PiToolNames.ts"
import type { ToolNames } from "./PiToolNames.ts"
import { scriptOutputSchema } from "./PiToolSchema.ts"
import { boundModelOutput, fitsModelText } from "./PiToolText.ts"
import { schemaFault } from "./PiSchemaFault.ts"
import { isJsonObject } from "../Protocol/Json.ts"
import { MODEL_TEXT_LIMITS } from "../Protocol/Limits.ts"

const MCP_EXTENSION_PREFIX = "checkfu.mcp."

export { MAX_TOOL_LIST_BYTES } from "./PiMcpTypes.ts"

/** Maximum combined byte budget for rendered script-discoverable MCP tool declarations across servers. */
const MAX_TOOL_CATALOG_BYTES = 1024 * 1024

const MAX_UNAVAILABLE_REASON_LENGTH = 300

const mcpToolPrefix = (server: string): string => `mcp__${server}__`

/** Discovery state of an MCP server's tools, either listed descriptors or an unavailable reason. */
export type McpServerTools =
	| { readonly status: "listed"; readonly tools: ReadonlyArray<McpToolDescriptor> }
	| {
			readonly status: "unavailable"
			readonly reason: string
			readonly error_type?: McpServerErrorType
	  }

const toolsJson = Schema.fromJsonString(McpToolDescriptors)
const encodeTools = Schema.encodeSync(toolsJson)

const mcpErrorType = (kind: McpFailureKind): McpServerErrorType =>
	kind === "authentication" ? MCP_AUTHENTICATION_FAILED : MCP_CONNECTION_FAILED

/** Structured description of why an MCP server's tool list could not be cached or used. */
export interface McpUnavailable {
	readonly unavailable: string
	readonly retry: boolean
	readonly error_type: McpServerErrorType
	readonly message: string
}

const unusable = (toolList: string): McpUnavailable => ({
	unavailable: `its tool list ${toolList}`,
	retry: false,
	error_type: MCP_CONNECTION_FAILED,
	message: `The MCP server's tool list ${toolList}.`,
})

/** Validates a tool-listing outcome against size limits and returns either cacheable descriptors or unavailability. */
export const cacheableTools = (
	listed: McpListOutcome,
): { readonly tools: ReadonlyArray<McpToolDescriptor> } | McpUnavailable => {
	if (!listed.ok) {
		return listed.tooLarge === true
			? unusable(`is more than the ${MAX_TOOL_LIST_BYTES} bytes or the pages a session reads`)
			: {
					unavailable: `its tools could not be listed (${truncateText(listed.message, MAX_UNAVAILABLE_REASON_LENGTH)})`,
					retry: true,
					error_type: mcpErrorType(listed.kind),
					message: listed.message,
				}
	}
	if (listed.tools === undefined) {
		return unusable("could not be read")
	}
	const text = encodeTools(listed.tools)
	const bytes = new TextEncoder().encode(text).byteLength
	return bytes <= MAX_TOOL_LIST_BYTES
		? { tools: listed.tools }
		: unusable(`is ${bytes} bytes, more than the ${MAX_TOOL_LIST_BYTES} a session keeps`)
}

const OPEN_SCHEMA: Schema.JsonObject = { type: "object" }
const UNCHECKED_INPUT =
	"The input schema this tool's server published could not be used, so arguments are sent to it unchecked."
type McpServerKind = "MCP server" | "HTTP API"

/** Builds a Pi tool declaration from an MCP descriptor, falling back to an open schema if invalid. */
const mcpToolDeclaration = (tool: McpToolDescriptor) => {
	const checked = schemaFault(tool.inputSchema) === null
	const outputSchema =
		tool.outputSchema !== undefined && schemaFault(tool.outputSchema) === null
			? tool.outputSchema
			: undefined
	return {
		...(tool.title === undefined ? {} : { title: tool.title }),
		description: checked ? tool.description : `${tool.description} ${UNCHECKED_INPUT}`.trim(),
		parameters: checked ? tool.inputSchema : OPEN_SCHEMA,
		outputSchema,
	}
}

const utf8 = new TextEncoder()

const catalogBytes = (
	server: string,
	tools: ReadonlyArray<McpToolDescriptor>,
	kind: McpServerKind | undefined,
): number =>
	tools.reduce((total, tool) => {
		const { description, parameters, outputSchema } = mcpToolDeclaration(tool)
		const name = `${mcpToolPrefix(server)}${tool.name}`
		const sample = renderToolSample({
			name,
			description,
			inputSchema: parameters,
			outputSchema: scriptOutputSchema(outputSchema, kind === "HTTP API"),
		})
		return (
			total + utf8.encode(JSON.stringify({ name, jsName: name, description: sample })).byteLength
		)
	}, 0)

/** Binding, discovered tool state, authorization metadata, and server kind for one MCP or API server. */
export interface McpServerEntry {
	readonly binding: McpServerBinding
	readonly tools: McpServerTools
	readonly authorization?: ToolAuthorization | null
	readonly kind?: McpServerKind
}

/** Marks servers whose allowed scripted tools would push the combined catalog past `MAX_TOOL_CATALOG_BYTES` as unavailable. */
export const withinCatalog = (
	servers: ReadonlyArray<McpServerEntry>,
	agentTools: ReadonlyArray<AgentTool> = [],
): ReadonlyArray<McpServerEntry> => {
	let total = 0
	return servers.map((server) => {
		if (server.tools.status !== "listed") {
			return server
		}
		const name = server.binding.name
		const scripted = server.tools.tools.filter(
			(tool) => mcpPermission(agentTools, server.binding, tool)?.permission === "allow",
		)
		const bytes = catalogBytes(name, scripted, server.kind)
		if (total + bytes > MAX_TOOL_CATALOG_BYTES) {
			return {
				...server,
				tools: {
					status: "unavailable",
					reason: `the agent's combined tool catalog is too large: this server's tools would take it past the ${MAX_TOOL_CATALOG_BYTES} bytes a script can start with, after the servers declared before it. Declare fewer or smaller MCP servers on the agent`,
				},
			}
		}
		total += bytes
		return server
	})
}

/** Resolved registry entry pairing an MCP server binding, tool descriptor, assigned names, and permission. */
export interface McpRegistered {
	readonly permissionSource: PermissionSource
	readonly permissionRule?: PermissionRule
	readonly binding: McpServerBinding
	readonly tool: McpToolDescriptor
	readonly names: ToolNames
	readonly permission: Permission
	readonly idempotent: boolean
	readonly authorization?: ToolAuthorization | null
}

/** Builds a tool-name registry and lookup function for all enabled tools across configured MCP servers. */
export const mcpRegistry = (
	servers: ReadonlyArray<McpServerEntry>,
	agentTools: ReadonlyArray<AgentTool> = [],
	existingNames: ReadonlyArray<ToolNames> = [],
) => {
	const offered = servers.flatMap(({ binding, tools, authorization }) => {
		if (tools.status !== "listed") {
			return []
		}
		const prefix = mcpToolPrefix(binding.name)
		return tools.tools.flatMap((tool) => {
			const decision = mcpPermission(agentTools, binding, tool)
			return decision === null
				? []
				: [
						{
							binding,
							tool,
							prefix,
							permission: decision.permission,
							permissionSource: decision.source,
							...(decision.permissionRule === undefined
								? {}
								: { permissionRule: decision.permissionRule }),
							idempotent: mcpIdempotent(agentTools, binding, tool.name),
							authorization,
						},
					]
		})
	})
	const offeredAs = new Map<string, Map<string, (typeof offered)[number]>>()
	for (const entry of offered) {
		const ofServer = offeredAs.get(entry.prefix) ?? new Map<string, (typeof offered)[number]>()
		offeredAs.set(entry.prefix, ofServer)
		if (!ofServer.has(entry.tool.name)) {
			ofServer.set(entry.tool.name, entry)
		}
	}
	const byName = new Map<string, McpRegistered>()
	for (const names of assignToolNames(
		[
			...offered.map(({ prefix, tool }) => ({ prefix, name: tool.name })),
			...agentTools.flatMap((tool) =>
				tool.type === "custom" ? [{ prefix: "", name: tool.name, kept: true }] : [],
			),
		],
		existingNames,
	)) {
		const entry = offeredAs.get(names.prefix)?.get(names.name)
		if (entry !== undefined) {
			byName.set(names.model, {
				permissionSource: entry.permissionSource,
				...(entry.permissionRule === undefined ? {} : { permissionRule: entry.permissionRule }),
				binding: entry.binding,
				tool: entry.tool,
				names,
				permission: entry.permission,
				idempotent: entry.idempotent,
				...(entry.authorization === undefined ? {} : { authorization: entry.authorization }),
			})
		}
	}
	const toolOf = (name: string) => {
		const registered = byName.get(name)
		return registered === undefined
			? undefined
			: {
					permissionSource: registered.permissionSource,
					...(registered.permissionRule === undefined
						? {}
						: { permissionRule: registered.permissionRule }),
					server: registered.binding.name,
					tool: registered.names.public,
					permission: registered.permission,
					...toolDisplay(registered.tool),
					...(schemaFault(registered.tool.inputSchema) === null
						? { inputSchema: registered.tool.inputSchema }
						: {}),
					...(registered.authorization === undefined
						? {}
						: { authorization: registered.authorization }),
				}
	}
	return { byName, toolOf }
}

/** Return type of `mcpRegistry` holding registered MCP tools by model name and lookup helper. */
export type McpRegistry = ReturnType<typeof mcpRegistry>

/** Callback executing a single MCP tool call against a server binding with optional abort and authorization. */
export type McpDispatch = (
	binding: McpServerBinding,
	tool: McpToolDescriptor,
	args: Schema.JsonObject,
	signal: AbortSignal | undefined,
	call: {
		readonly callId?: string
		readonly taskId?: number
		readonly approval?: CallerApproval
		readonly authorization?: ToolAuthorization | null
		readonly continuation?: McpContinuation
	},
) => Promise<McpCallOutcome>

/** Where a call the server paused for input waits: its input requests and the state to send back. */
const PausedCall = Schema.Struct({
	input_requests: McpInputRequestsSchema,
	request_state: Schema.optionalKey(Schema.String),
})
type PausedCall = typeof PausedCall.Type
const decodePausedCall = Schema.decodeUnknownOption(PausedCall)

const readRemoteTask = Schema.decodeUnknownOption(
	Schema.Struct({
		taskId: Schema.String,
		delay: Schema.Int,
		url: Schema.String,
		vault: Schema.NullOr(Schema.String),
		credential: Schema.NullOr(Schema.String),
		authorization: Schema.optionalKey(ToolAuthorization),
	}),
)
const DECLINED = { action: "decline" } as const

const parseAnswer = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))

const isResult = (value: Schema.Json | undefined): value is Schema.JsonObject =>
	isJsonObject(value) && typeof value["action"] === "string"

/**
 * The answers a person's result gives a paused call's requests. The result is JSON: one elicitation result
 * (`{"action":"accept","content":{...}}`) when the server asked one thing, or those results keyed as the server keyed
 * its requests. Anything else, or no answer at all, declines every request.
 */
export const continuationOf = (
	paused: PausedCall,
	text: string | undefined,
): Extract<McpContinuation, { readonly inputResponses: unknown }> => {
	const keys = Object.keys(paused.input_requests)
	const parsed = text === undefined ? undefined : Option.getOrUndefined(parseAnswer(text))
	const answerOf = (key: string): Schema.JsonObject => {
		if (keys.length === 1 && isResult(parsed)) {
			return parsed
		}
		const keyed = isJsonObject(parsed) ? parsed[key] : undefined
		return isResult(keyed) ? keyed : DECLINED
	}
	return {
		inputResponses: Object.fromEntries(keys.map((key) => [key, answerOf(key)])),
		...(paused.request_state === undefined ? {} : { requestState: paused.request_state }),
	}
}

const pausedFrom = (inputRequests: McpInputRequests, requestState?: string): PausedCall => ({
	input_requests: inputRequests,
	...(requestState === undefined ? {} : { request_state: requestState }),
})

/** Workspace callbacks allowing MCP tool execution to save spilled files and check model image support. */
export interface McpResultWorkspace {
	readonly admittedTurn: () => number
	readonly acceptsImages: (provider: string, modelId: string) => boolean
	/** True when no person answers this session, so a server's request for input is declined at once. */
	readonly nobodyAnswers?: () => boolean
	readonly saveFiles: (
		files: ReadonlyArray<ToolResultFile>,
		turn: number,
		taskId: number,
		signal: AbortSignal | undefined,
	) => Promise<boolean>
}

/** Creates a Pi Durable extension registering all allowed tools and namespace metadata for an MCP server. */
export const mcpExtension = (
	binding: McpServerBinding,
	tools: McpServerTools,
	registry: McpRegistry,
	dispatch: McpDispatch,
	kind: McpServerKind = "MCP server",
	workspace?: McpResultWorkspace,
	scriptDiscoverable = true,
): Extension => {
	const { host } = new URL(binding.url)
	const registrations: Array<ToolRegistration> = []
	const http = kind === "HTTP API"
	for (const [name, { binding: owner, tool, permission, idempotent }] of registry.byName) {
		if (owner.name !== binding.name) {
			continue
		}
		const { description, parameters, outputSchema } = mcpToolDeclaration(tool)
		const hasScriptValue = !http || outputSchema !== undefined
		const taskOf = (checkpoint: unknown) => Option.getOrUndefined(readRemoteTask(checkpoint))
		const matches = (task: NonNullable<ReturnType<typeof taskOf>>) =>
			task.url === binding.url &&
			task.vault === binding.vault_id &&
			task.credential === binding.credential_id
		const cancel = async (
			taskId: string,
			api: { readonly callId: string; readonly taskId: number },
			authorization?: ToolAuthorization,
		) => {
			await dispatch(binding, tool, {}, AbortSignal.timeout(5000), {
				callId: api.callId,
				taskId: api.taskId,
				approval: permission === "ask" ? "approved" : "allowed",
				...(authorization ? { authorization } : {}),
				continuation: { task: "cancel", taskId },
			})
		}
		registrations.push({
			name,
			description,
			parameters,
			...(!hasScriptValue
				? {}
				: { structuredOutputSchema: scriptOutputSchema(outputSchema, http) }),
			deferred: true,
			replay: idempotent ? "safe" : "unsafe",
			...(scriptDiscoverable && permission === "allow" ? {} : { callers: ["model" as const] }),
			outputLimits: MODEL_TEXT_LIMITS,
			cancel: async (_args, api) => {
				const task = taskOf(api.checkpoint)
				if (task && matches(task)) {
					await cancel(task.taskId, api, task.authorization)
				}
			},
			execute: async (args, api, context) => {
				const remote = taskOf(api.checkpoint)
				const paused = Option.getOrUndefined(decodePausedCall(api.checkpoint))
				if (api.checkpoint !== undefined && !paused && !remote) {
					return {
						output: [{ type: "text", text: "The MCP call could not be restored." }],
						isError: true,
					}
				}
				if (remote && !matches(remote)) {
					return {
						output: [{ type: "text", text: "The MCP server changed while its task was running." }],
						isError: true,
					}
				}
				const turn = workspace?.admittedTurn()
				const signal = context.abortSignal
				const approved =
					permission === "ask" && binding.credential_id !== null
						? (actionAuthorization(await api.memo(ACTION_MEMO, context)) ?? null)
						: undefined
				const input = isJsonObject(args) ? args : {}
				const parkForInput = (asked: PausedCall) => {
					const shown = { input_requests: asked.input_requests }
					return fitsAParkedCall(shown)
						? parkForResult(
								api,
								context,
								{
									name: tool.name,
									mcp_server_name: binding.name,
									input: shown,
									...(approved ? { authorization: approved } : {}),
								},
								asked,
							)
						: {
								output: [
									{
										type: "text" as const,
										text: `${tool.name} asked for more input than a session can show, so the call ended.`,
									},
								],
								isError: true,
							}
				}
				let continuation: McpContinuation | undefined
				if (paused !== undefined) {
					const answer = await parkedCallResult(api, context)
					if (answer === undefined) {
						return parkForInput(paused)
					}
					continuation = continuationOf(
						paused,
						answer.kind === "value" && !answer.value.is_error ? answer.value.text : undefined,
					)
				}
				const send = (next: McpContinuation | undefined) =>
					dispatch(binding, tool, input, signal, {
						callId: api.callId,
						taskId: api.taskId,
						approval: permission === "ask" ? "approved" : "allowed",
						...(approved === undefined ? {} : { authorization: approved }),
						...(next === undefined ? {} : { continuation: next }),
					})
				let outcome = await send(
					remote
						? { task: "get", taskId: remote.taskId }
						: (continuation ?? (http ? undefined : { task: "start" })),
				)
				if (!outcome.ok && outcome.kind === "working") {
					const delay = Math.max(
						outcome.pollIntervalMs ?? 0,
						Math.min(30_000, (remote?.delay ?? 500) * 2),
					)
					if (signal?.aborted) {
						await cancel(outcome.taskId, api, approved ?? undefined)
						signal.throwIfAborted()
					}
					return {
						kind: "sleep",
						until: api.now() + delay,
						checkpoint: {
							taskId: outcome.taskId,
							delay,
							url: binding.url,
							vault: binding.vault_id,
							credential: binding.credential_id,
							...(approved ? { authorization: approved } : {}),
						},
					}
				}
				if (remote && signal?.aborted) {
					await cancel(remote.taskId, api, remote.authorization)
				}
				if (!outcome.ok && outcome.kind === "input_required") {
					const asked = pausedFrom(outcome.inputRequests, outcome.requestState)
					if (paused === undefined && workspace?.nobodyAnswers?.() !== true) {
						return parkForInput(asked)
					}
					// One question a call: a server that asks again after its answer, or that nobody can answer, is declined.
					outcome = await send(continuationOf(asked, undefined))
				}
				if (!outcome.ok && (outcome.kind === "input_required" || outcome.kind === "working")) {
					return {
						output: [
							{
								type: "text" as const,
								text: `${tool.name} asked for input again after it was declined, so the call ended.`,
							},
						],
						isError: true,
					}
				}
				if (!outcome.ok) {
					return {
						output: [
							{
								type: "text" as const,
								text:
									idempotent && outcome.unconfirmed === true
										? `${mcpFailureText(outcome)} ${MCP_IDEMPOTENT_RETRY}`
										: mcpFailureText(outcome),
							},
						],
						isError: true,
						...(outcome.unconfirmed === true ? { details: { [MCP_UNCONFIRMED_KEY]: true } } : {}),
					}
				}
				const structured = isJsonValue(outcome.structuredContent)
					? outcome.structuredContent
					: undefined
				let prepared: Awaited<ReturnType<typeof prepareMcpToolResult>> | undefined
				if (workspace !== undefined && turn !== undefined) {
					// Only direct model calls need the workspace file and image projection.
					const input = (await api.getTask(api.taskId, context))?.input
					if (isJsonObject(input) && input["kind"] === "model") {
						const model = (await api.agent(context)).model
						signal?.throwIfAborted()
						prepared = await prepareMcpToolResult(
							outcome,
							{ turn, taskId: api.taskId },
							(files) => workspace.saveFiles(files, turn, api.taskId, signal),
							model !== undefined && workspace.acceptsImages(model.provider, model.modelId),
							fitsModelText,
						)
					}
				}
				const blocks = prepared?.content ?? [...outcome.content]
				const isError = prepared?.isError ?? outcome.isError
				const preface = prepared?.preface ?? []
				const output = boundModelOutput(
					prepared === undefined && blocks.length === 0 && structured !== undefined
						? [{ type: "text" as const, text: JSON.stringify(structured) }]
						: blocks,
					`The result of ${tool.name}`,
					{ preface, ...(prepared?.full === undefined ? {} : { saved: prepared.full }) },
				)
				const value =
					structured === undefined && (http || outputSchema === undefined)
						? output
								.slice(preface.length)
								.flatMap((part) => (part.type === "text" ? [part.text] : []))
								.join("\n")
						: structured
				const published = publishedMcpResult(outcome)
				return {
					output,
					isError,
					details: {
						[MCP_PUBLISHED_KEY]: {
							content: published.content.map(({ type, text }) => ({ type, text })),
							...(published.truncated === true ? { truncated: true } : {}),
						},
					},
					...(prepared?.truncated === true
						? {
								diagnostics: [
									{
										severity: "warn" as const,
										code: "truncated",
										message: "The tool result was truncated.",
									},
								],
							}
						: {}),
					// Pi uses the validated branch of the script's result schema, including text.
					...(!isError && hasScriptValue && value !== undefined ? { structuredOutput: value } : {}),
				}
			},
		})
	}
	return {
		name: `${MCP_EXTENSION_PREFIX}${binding.name}`,
		namespace: {
			name: binding.name,
			description:
				tools.status === "listed"
					? `${kind} at ${host}.`
					: `${kind} at ${host}. Its tools are not available: ${tools.reason}.`,
		},
		tools: registrations,
	}
}
