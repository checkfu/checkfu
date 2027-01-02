import { connectorRules } from "../Protocol/ConnectorRules.ts"
import type { AgentTool, CustomTool, McpServerBinding } from "../Protocol/Connectors.ts"
import { toolUseDisplay, toolUseId, toolUseOf, turnCalls } from "../Protocol/ToolEventBounds.ts"
import type { ToolDisplay, TurnCalls } from "../Protocol/ToolEventBounds.ts"
import {
	MAX_ACTION_INPUT_JSON_LENGTH,
	MAX_TOOL_INPUT_JSON_LENGTH,
	PermissionRule,
	PermissionSource,
	ResourceId,
	ToolAnnotations,
	ToolTitle,
	UNANSWERED_CONFIRMATION,
	UNATTENDED_APPROVAL_REFUSAL,
	UNATTENDED_RESULT_REFUSAL,
} from "../Protocol/SessionFields.ts"
import type { Unattended } from "../Protocol/SessionFields.ts"
import { truncateText } from "../Protocol/TextBounds.ts"
import { toolEffect } from "@checkfu/integrations/connectors"
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context"
import { isJsonValue } from "@earendil-works/chord/json"
import {
	ROOT_CONVERSATION_ID,
	ToolTask,
	defineExtension,
	defineSignal,
	hook,
} from "@earendil-works/pi-durable"
import type {
	ConversationId,
	Extension,
	Harness,
	JsonObject,
	SignalResult,
	SignalToken,
	TaskGraph,
	TaskId,
	ToolHookCall,
	ToolRegistration,
} from "@earendil-works/pi-durable"
import { arr, bool, map, obj, opt, str, unknown, unsafe } from "@earendil-works/pi-schema"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { ToolAuthorization } from "../Protocol/ToolAuthorization.ts"
import { BUILTIN_TOOL_SERVER } from "../Protocol/BuiltinTools.ts"
import { ASK_USER_TOOL, AskUserInput, askUserQuestionFault } from "../Protocol/AskUser.ts"
import { MCP_UNCONFIRMED_KEY, mcpFailureText } from "./PiMcpTypes.ts"
import { blockAtGate } from "./PiRejection.ts"
import {
	SUBAGENT_MEMO,
	subagentConversationOf,
	subagentRequestId,
	subagentToolOf,
} from "./Subagent.ts"
import type { HarnessImage } from "../Harness/TurnContract.ts"
import { toolLimitMessage } from "../Harness/ToolLimit.ts"
import { contentWithImages, hasImages } from "./PiImages.ts"

const ToolConfirmationSignal = defineSignal({
	name: "checkfu.tool_confirmation",
	version: 1,
	schema: obj({
		allow: bool(),
		deny_message: str(),
		unanswered: opt(bool()),
		edited_input: opt(unsafe<JsonObject>(map(unknown()))),
	}),
})

const CustomToolResultSignal = defineSignal({
	name: "checkfu.custom_tool_result",
	version: 1,
	schema: obj({
		text: str(),
		is_error: bool(),
		images: opt(arr(obj({ media_type: str(), data: str() }))),
	}),
})

const ANSWER = "answer"
const ACTION_SIGNAL_NAMES = new Set<string>([
	ToolConfirmationSignal.name,
	CustomToolResultSignal.name,
])

/**
 * Fast predicate over an observed `TaskGraph` indicating whether the harness might currently be
 * parked on one or more tool confirmation or custom tool result signals.
 */
export const mayHaveParkedActions = (graph: TaskGraph): boolean => {
	let hasSleepingAction = false
	for (const node of Object.values(graph.tasks)) {
		if (
			node.kind === "pi.generation" &&
			(node.state.status === "pending" || node.state.status === "running")
		) {
			return false
		}
		if (node.kind !== "pi.tool") {
			continue
		}
		const sleepingOnAction =
			node.state.status === "sleeping" &&
			node.state.signals?.some((entry) => ACTION_SIGNAL_NAMES.has(entry.signal)) === true
		if (sleepingOnAction) {
			hasSleepingAction = true
			continue
		}
		// Only a subagent tool (which owns a child conversation) may remain non-sleeping while parked.
		if (node.conversations.length === 0) {
			return false
		}
	}
	return hasSleepingAction
}

/** Task memo key recording a tool call parked for user confirmation or custom tool result. */
export const ACTION_MEMO = "checkfu.action"
/** Set on a call that runs without waiting for anyone, so a look at a running turn can show it as running. */
export const RUNS_MEMO = "checkfu.runs"

/** Schema for the memo stored on a parked tool task awaiting confirmation or a result. */
export const ActionMemo = Schema.Struct({
	awaits: Schema.Literals(["confirmation", "result"]),
	name: Schema.String,
	mcp_server_name: Schema.String,
	tool_title: Schema.optionalKey(ToolTitle),
	tool_annotations: Schema.optionalKey(ToolAnnotations),
	permission_source: Schema.optionalKey(PermissionSource),
	permission_rule: Schema.optionalKey(PermissionRule),
	authorization: Schema.optionalKey(ToolAuthorization),
	input: Schema.JsonObject,
	input_schema: Schema.optionalKey(Schema.JsonObject),
})
/** Decoded memo payload for a parked tool task awaiting confirmation or a result. */
export type ActionMemo = typeof ActionMemo.Type
const readMemo = Schema.decodeUnknownOption(ActionMemo)
/** Extracts the optional `ToolAuthorization` metadata from a raw action memo value. */
export const actionAuthorization = (value: unknown) =>
	Option.getOrUndefined(readMemo(value))?.authorization

/** Effective tool execution policy: run immediately or ask for approval. */
export type Permission = "allow" | "ask"

/** Resolved permission outcome paired with the policy source that produced it. */
export interface PermissionDecision {
	readonly permission: Permission
	readonly source: PermissionSource
	readonly permissionRule?: PermissionRule
}

const connectorToolset = (
	tools: ReadonlyArray<AgentTool>,
	server: Pick<McpServerBinding, "name">,
) =>
	tools.find(
		(declared) =>
			(declared.type === "mcp_toolset" && declared.mcp_server_name === server.name) ||
			(declared.type === "openapi_toolset" && declared.name === server.name),
	)

/** Whether the agent's owner marked a tool of an MCP server or OpenAPI toolset idempotent. */
export const mcpIdempotent = (
	tools: ReadonlyArray<AgentTool>,
	server: Pick<McpServerBinding, "name">,
	tool: string,
): boolean => {
	const toolset = connectorToolset(tools, server)
	const configured =
		toolset?.type === "mcp_toolset" || toolset?.type === "openapi_toolset" ? toolset : undefined
	const named = connectorRules(configured?.configs, tool).exact
	return (named?.idempotent ?? configured?.default_config?.idempotent) === true
}

/**
 * Evaluates the permission policy for a tool of an MCP server or OpenAPI toolset. With no policy,
 * a call whose effect is read runs and every other call asks. An MCP tool's effect comes from its
 * annotations only when the server is from the catalog.
 */
export const mcpPermission = (
	tools: ReadonlyArray<AgentTool>,
	server: Pick<McpServerBinding, "name" | "catalog">,
	tool: { readonly name: string; readonly annotations?: { readonly readOnlyHint?: boolean } },
): PermissionDecision | null => {
	const toolset = connectorToolset(tools, server)
	const configured =
		toolset?.type === "mcp_toolset" || toolset?.type === "openapi_toolset" ? toolset : undefined
	const { exact: named, rule } = connectorRules(configured?.configs, tool.name)
	if ((named?.enabled ?? configured?.default_config?.enabled) === false) {
		return null
	}
	const policy =
		rule?.permission_policy?.type ?? configured?.default_config?.permission_policy?.type
	const matched =
		rule?.match === undefined ? {} : { permissionRule: { match: rule.match, name: rule.name } }
	const api = toolset?.type === "openapi_toolset" ? toolset : undefined
	const operation = api?.operations.find((operation) => operation.name === tool.name)
	if (policy === undefined) {
		const reads =
			api === undefined
				? toolEffect(tool, { trusted: server.catalog }) === "read"
				: operation?.effect === "read"
		return {
			...matched,
			permission: reads ? "allow" : "ask",
			source: !reads ? "default" : api === undefined ? "annotation" : "method",
		}
	}
	if (policy === "allow_read_only") {
		const reads =
			api === undefined
				? tool.annotations?.readOnlyHint === true
				: (operation?.method === "get" || operation?.method === "head") &&
					(operation.effect ?? "read") === "read"
		return {
			...matched,
			permission: reads ? "allow" : "ask",
			source: api === undefined ? "annotation" : "method",
		}
	}
	return {
		...matched,
		permission: policy === "always_allow" ? "allow" : "ask",
		source: rule?.permission_policy === undefined ? "default" : "configured",
	}
}

const publishable = Schema.is(ResourceId)

/** Pre-execution gate verdict determining whether a tool runs, requests approval, or is refused. */
export type GateDecision =
	| { readonly kind: "run" }
	| (ToolDisplay & {
			readonly kind: "ask"
			readonly server: string
			readonly tool: string
			readonly authorization?: ToolAuthorization | null
			readonly inputSchema?: Schema.JsonObject
	  })
	| { readonly kind: "refuse"; readonly message: string }

/** Decides whether a tool call should run, park for approval, or be refused before execution. */
export const gateDecision = (
	call: Pick<ToolHookCall, "name" | "parent">,
	toolOf: (name: string) =>
		| (ToolDisplay & {
				readonly server: string
				readonly tool: string
				readonly permission?: Permission
				readonly authorization?: ToolAuthorization | null
				readonly inputSchema?: Schema.JsonObject
		  })
		| undefined,
	attendance?: Unattended,
): GateDecision => {
	const mcp = toolOf(call.name)
	if (mcp === undefined || mcp.permission !== "ask") {
		return { kind: "run" }
	}
	if (attendance !== undefined && attendance.approvals !== "wait") {
		return {
			kind: "refuse",
			message: UNATTENDED_APPROVAL_REFUSAL,
		}
	}
	if (call.parent !== undefined) {
		return {
			kind: "refuse",
			message: `${mcp.tool} needs a person's approval, which a script cannot wait for. Call ${call.name} directly as its own tool call and it will ask the user for approval.`,
		}
	}
	if (!publishable(mcp.tool)) {
		return {
			kind: "refuse",
			message: `This tool of ${mcp.server} has a name too long to ask a person about, so it cannot be called.`,
		}
	}
	return {
		kind: "ask",
		server: mcp.server,
		tool: mcp.tool,
		...(mcp.title === undefined ? {} : { title: mcp.title }),
		...(mcp.annotations === undefined ? {} : { annotations: mcp.annotations }),
		...(mcp.permissionRule === undefined ? {} : { permissionRule: mcp.permissionRule }),
		...(mcp.permissionSource === undefined ? {} : { permissionSource: mcp.permissionSource }),
		...(mcp.authorization === undefined ? {} : { authorization: mcp.authorization }),
		...(mcp.inputSchema === undefined ? {} : { inputSchema: mcp.inputSchema }),
	}
}

const jsonObjectOf = (value: unknown): JsonObject | undefined =>
	isJsonValue(value) && typeof value === "object" && value !== null && !Array.isArray(value)
		? value
		: undefined

const fitsAnAction = (input: JsonObject): boolean =>
	JSON.stringify(input).length <= MAX_ACTION_INPUT_JSON_LENGTH

const tooLarge = (name: string) =>
	`The arguments of ${name} are more than ${MAX_ACTION_INPUT_JSON_LENGTH} characters of JSON, too large to wait on an answer. Call it with smaller arguments.`

const denial = (message: string) =>
	message.length === 0 ? "The user denied this call." : `The user denied this call: ${message}`

const changedInput = (input: JsonObject) => ({
	type: "text" as const,
	text: `The user approved this call with a changed input, used in place of the one you sent: ${truncateText(JSON.stringify(input), MAX_TOOL_INPUT_JSON_LENGTH)}`,
})

const NOBODY_ANSWERS = UNATTENDED_RESULT_REFUSAL

const turnFull = (limit: number) =>
	`This turn has recorded ${limit} tool calls, its limit, so a call that waits for an answer cannot start in it. Finish the turn; the call can be made in the next one.`

const decodeQuestion = Schema.decodeUnknownOption(AskUserInput)

/** Why an `ask_user` call cannot wait for an answer; `undefined` for any other tool. */
const questionFault = (name: string, args: unknown): string | undefined => {
	if (name !== ASK_USER_TOOL) {
		return undefined
	}
	const question = decodeQuestion(args)
	return Option.isNone(question) ? undefined : askUserQuestionFault(question.value)
}

/** Pi Durable extension enforcing tool permissions, call limits, approval sleeps, and interruption notes. */
export const actionsExtension = (
	baseToolOf: Parameters<typeof gateDecision>[1],
	calls: Pick<TurnCalls, "admit" | "limit"> = turnCalls(),
	waitsForAResult: (name: string) => boolean = () => false,
	unattended: () => Unattended | undefined = () => undefined,
	markToolLimit?: () => void,
): Extension => {
	const place = (call: ToolHookCall, taskId: number) =>
		(call.parent === undefined || calls.admit(call.parent.taskId)) && calls.admit(taskId)
	return defineExtension({
		name: "checkfu.actions",
		hooks: [
			hook(ToolTask, {
				beforeTool: async (call, api, context) => {
					const toolOf = await subagentToolOf(api, baseToolOf, context)
					const placed = () => place(call, api.taskId)
					const exhausted = () => {
						markToolLimit?.()
						return blockAtGate(
							api,
							(markToolLimit === undefined ? turnFull : toolLimitMessage)(calls.limit),
							context,
						)
					}
					const attendance = unattended()
					const decision = gateDecision(call, toolOf, attendance)
					// A call someone was asked about keeps to their answer, even once its tool no longer asks.
					const asked = (await api.memo(ACTION_MEMO, context)) !== undefined
					if (decision.kind === "run" && !asked) {
						const unaskable = questionFault(call.name, call.arguments)
						if (unaskable !== undefined) {
							return blockAtGate(api, unaskable, context)
						}
						if (!waitsForAResult(call.name)) {
							if (markToolLimit !== undefined && !placed()) {
								return exhausted()
							}
							await api.memo(RUNS_MEMO, true, context)
							return undefined
						}
						if (attendance?.custom_tools === "refuse") {
							return blockAtGate(api, NOBODY_ANSWERS, context)
						}
						if (!fitsAnAction(jsonObjectOf(call.arguments) ?? {})) {
							return blockAtGate(api, tooLarge(call.name), context)
						}
						return placed() ? undefined : exhausted()
					}
					if (decision.kind === "refuse") {
						return blockAtGate(api, decision.message, context)
					}
					const input = jsonObjectOf(call.arguments) ?? {}
					if (!asked && !fitsAnAction(input)) {
						return blockAtGate(api, tooLarge(call.name), context)
					}
					if (!placed()) {
						return exhausted()
					}
					if (!asked && decision.kind === "ask") {
						const schema = jsonObjectOf(decision.inputSchema)
						await api.memo(
							ACTION_MEMO,
							{
								awaits: "confirmation",
								name: decision.tool,
								mcp_server_name: decision.server,
								...toolUseDisplay(decision),
								input,
								...(schema !== undefined && fitsAnAction(schema) ? { input_schema: schema } : {}),
								...(!decision.authorization ? {} : { authorization: decision.authorization }),
							},
							context,
						)
					}
					const answer = await api.readSignal(ToolConfirmationSignal, ANSWER, context)
					if (answer === undefined) {
						return { sleep: { signals: [ToolConfirmationSignal.key(ANSWER)] } }
					}
					return answer.kind === "value" && answer.value.allow
						? answer.value.edited_input === undefined
							? undefined
							: { arguments: answer.value.edited_input }
						: blockAtGate(
								api,
								answer.kind !== "value"
									? denial("")
									: answer.value.unanswered === true
										? UNANSWERED_CONFIRMATION
										: denial(answer.value.deny_message),
								context,
							)
				},
				afterTool: async (call, result, api, context) => {
					// A call refused before it could run counts too, or a model repeating one would never stop.
					if (markToolLimit !== undefined && !place(call, api.taskId)) {
						markToolLimit()
					}
					const toolOf = await subagentToolOf(api, baseToolOf, context)
					const waited = (await api.memo(ACTION_MEMO, context)) !== undefined
					// Pi reports an interrupted execution intent on recovery and never reruns it.
					const gated = toolOf(call.name)
					const interrupted =
						gated !== undefined &&
						gated.server !== BUILTIN_TOOL_SERVER &&
						result.diagnostics?.some(({ code }) => code === "interrupted") === true
					if (!waited && !interrupted) {
						return undefined
					}
					const answer = waited
						? await api.readSignal(ToolConfirmationSignal, ANSWER, context)
						: undefined
					const edited = answer?.kind === "value" ? answer.value.edited_input : undefined
					const details =
						typeof result.details === "object" &&
						result.details !== null &&
						!Array.isArray(result.details)
							? result.details
							: {}
					return {
						...result,
						details: {
							...details,
							...(waited ? { checkfu_action: true } : {}),
							...(interrupted ? { [MCP_UNCONFIRMED_KEY]: true } : {}),
						},
						...(interrupted || edited !== undefined
							? {
									output: [
										...(edited === undefined ? [] : [changedInput(edited)]),
										...(interrupted
											? [
													{
														type: "text" as const,
														text: mcpFailureText({
															unconfirmed: true,
															message:
																"Execution was interrupted before a tool result was recorded.",
														}),
													},
												]
											: []),
										...(result.output ?? []),
									],
								}
							: {}),
					}
				},
			}),
		],
	})
}

/** Checks whether tool result details indicate the call paused for user confirmation or input. */
export const waitedOnAnAnswer = (details: unknown): boolean =>
	typeof details === "object" &&
	details !== null &&
	(details as { readonly checkfu_action?: unknown }).checkfu_action === true

type ToolExecute = NonNullable<ToolRegistration["execute"]>
type ToolExecutionApi = Parameters<ToolExecute>[1]
type ToolContext = Parameters<ToolExecute>[2]

/** What a person sent for a call parked for a result, once it has arrived. */
export const parkedCallResult = (api: ToolExecutionApi, context: ToolContext) =>
	api.readSignal(CustomToolResultSignal, ANSWER, context)

/** Parks a call until a person sends its result; `memo` is what the session shows them. */
export const parkForResult = async (
	api: ToolExecutionApi,
	context: ToolContext,
	memo: Omit<ActionMemo, "awaits">,
	checkpoint: unknown,
) => {
	await api.memo(ACTION_MEMO, jsonObjectOf({ ...memo, awaits: "result" }) ?? {}, context)
	return {
		kind: "sleep" as const,
		signals: [CustomToolResultSignal.key(ANSWER)],
		checkpoint: jsonObjectOf(checkpoint) ?? {},
	}
}

/** Whether `input` is small enough to wait on a person's answer. */
export const fitsAParkedCall = (input: unknown): boolean => {
	const object = jsonObjectOf(input)
	return object !== undefined && fitsAnAction(object)
}

/** Pi Durable extension exposing session custom tools that sleep until an external result signal arrives. */
export const customToolsExtension = (tools: ReadonlyArray<CustomTool>): Extension =>
	defineExtension({
		name: "checkfu.custom-tools",
		tools: tools.map((tool): ToolRegistration => ({
			name: tool.name,
			description: tool.description,
			parameters: tool.input_schema,
			...(tool.deferred === true ? { deferred: true } : {}),
			callers: ["model"],
			replay: "safe",
			execute: async (args, api, context) => {
				const answer = await api.readSignal(CustomToolResultSignal, ANSWER, context)
				if (answer !== undefined) {
					return answer.kind === "value"
						? {
								output:
									answer.value.images === undefined
										? [{ type: "text", text: answer.value.text }]
										: contentWithImages(answer.value.text, answer.value.images),
								isError: answer.value.is_error,
							}
						: { output: [{ type: "text", text: "No result arrived." }], isError: true }
				}
				const input = jsonObjectOf(args) ?? {}
				if (!fitsAnAction(input)) {
					return { output: [{ type: "text", text: tooLarge(tool.name) }], isError: true }
				}
				await api.memo(
					ACTION_MEMO,
					{ awaits: "result", name: tool.name, mcp_server_name: "", input },
					context,
				)
				return { kind: "sleep", signals: [CustomToolResultSignal.key(ANSWER)], checkpoint: input }
			},
		})),
	})

/** Pending tool confirmation or custom tool request correlated with its public `tool_use_id`. */
export interface ParkedAction extends ActionMemo {
	readonly tool_use_id: string
	readonly subagent_id?: string
}

/** A subagent call waits on its child; it is parked when the child's input is still in progress. */
const childAtWork = async (pi: Harness, taskId: TaskId, memos: unknown): Promise<boolean> => {
	const child = subagentConversationOf(memos)
	if (child === undefined) {
		return false
	}
	const input = await pi.commit(
		(tx) => tx.submissionByRequest(child, subagentRequestId(taskId)),
		BACKGROUND_CONTEXT,
	)
	return input?.status === "placed"
}

/** Inspects the harness and returns all currently parked actions if no generation or tool is active. */
export const parkedActions = async (
	pi: Harness,
	turn: number,
): Promise<ReadonlyArray<ParkedAction> | undefined> => {
	const inspection = await pi.inspect(BACKGROUND_CONTEXT)
	const parked: Array<ParkedAction> = []
	const owners = new Map<ConversationId, string | undefined>()
	const subagentOf = async (conversation: ConversationId) => {
		if (conversation === ROOT_CONVERSATION_ID) {
			return undefined
		}
		if (!owners.has(conversation)) {
			const record = await pi.commit((tx) => tx.conversation(conversation), BACKGROUND_CONTEXT)
			owners.set(
				conversation,
				record?.owner === undefined ? undefined : toolUseId(turn, record.owner.taskId),
			)
		}
		return owners.get(conversation)
	}
	for (const task of inspection.tasks) {
		if (
			task.record.kind === "pi.generation" &&
			(task.state.kind === "running" || task.state.kind === "pending")
		) {
			return undefined
		}
		if (task.record.kind !== "pi.tool") {
			continue
		}
		if (task.record.memos?.[SUBAGENT_MEMO] !== undefined) {
			if (await childAtWork(pi, task.record.id, task.record.memos)) {
				continue
			}
			return undefined
		}
		const memo = readMemo(task.record.memos?.[ACTION_MEMO])
		if (task.state.kind !== "sleeping" || memo._tag === "None") {
			return undefined
		}
		const subagent_id = await subagentOf(task.record.conversationId)
		parked.push({
			tool_use_id: toolUseId(turn, task.record.id),
			...memo.value,
			...(subagent_id === undefined ? {} : { subagent_id }),
		})
	}
	return parked.length === 0
		? undefined
		: parked.toSorted((a, b) => a.tool_use_id.localeCompare(b.tool_use_id))
}

/** User confirmation decision or external custom tool result delivered to resume a parked task. */
export type ActionAnswer =
	| {
			readonly type: "confirmation"
			readonly allow: boolean
			readonly deny_message: string
			readonly unanswered?: true
			readonly edited_input?: Schema.JsonObject
	  }
	| {
			readonly type: "result"
			readonly text: string
			readonly images?: ReadonlyArray<HarnessImage>
			readonly is_error: boolean
	  }

/** Delivers a confirmation or custom tool result signal to the sleeping task matching `tool_use_id`. */
export const deliverAnswer = async (
	pi: Harness,
	signal: <T>(
		taskId: TaskId,
		token: SignalToken<T>,
		key: string,
		value: T,
	) => Promise<SignalResult>,
	tool_use_id: string,
	answer: ActionAnswer,
): Promise<"delivered" | "gone"> => {
	const call = toolUseOf(tool_use_id)
	if (call === undefined) {
		return "gone"
	}
	const inspection = await pi.inspect(BACKGROUND_CONTEXT)
	const task = inspection.tasks.find(
		(live) => live.record.kind === "pi.tool" && live.record.id === call.task_id,
	)?.record.id
	if (task === undefined) {
		return "gone"
	}
	const delivered =
		answer.type === "confirmation"
			? signal(task, ToolConfirmationSignal, ANSWER, {
					allow: answer.allow,
					deny_message: answer.deny_message,
					...(answer.unanswered === true ? { unanswered: true } : {}),
					...(answer.edited_input === undefined ? {} : { edited_input: answer.edited_input }),
				})
			: signal(task, CustomToolResultSignal, ANSWER, {
					text: answer.text,
					is_error: answer.is_error,
					...(hasImages(answer.images)
						? { images: answer.images.map(({ media_type, data }) => ({ media_type, data })) }
						: {}),
				})
	return delivered.then((result) =>
		result === "delivered" || result === "duplicate" ? "delivered" : "gone",
	)
}
