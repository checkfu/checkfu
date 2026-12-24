import type { Extension, ToolExecutionResult, ToolRegistration } from "@earendil-works/pi-durable"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"
import { MachineTime } from "../Protocol/SessionFields.ts"
import { workspaceOutputLimits } from "./Tools.ts"
import type { WorkspaceTool, WorkspaceToolCall, WorkspaceToolResult } from "./Tools.ts"

export const WORKSPACE_EXTENSION = "checkfu.workspace"

/** Workspace tools that change nothing in the workspace. */
export const READ_ONLY_WORKSPACE_TOOLS: ReadonlySet<string> = new Set([
	"read",
	"ls",
	"find",
	"grep",
	"workspace_history",
	"workspace_diff",
])

/**
 * Read-only workspace tools that rerun after a crash cut them off. find and grep match a model's pattern, which can run
 * until the isolate is reset, so a cut-off search ends interrupted instead of running again.
 */
const REPLAY_SAFE_WORKSPACE_TOOLS: ReadonlySet<string> = new Set([
	"read",
	"ls",
	"workspace_history",
	"workspace_diff",
])

const MACHINE_TIME_KEY = "checkfu_machine"
const decodeMachineTime = Schema.decodeUnknownOption(MachineTime)

/** Reads the machine time a workspace tool reported in its result's details, if any. */
export const machineTimeIn = (details: unknown): MachineTime | undefined =>
	Predicate.hasProperty(details, MACHINE_TIME_KEY)
		? Option.getOrUndefined(decodeMachineTime(details[MACHINE_TIME_KEY]))
		: undefined

/**
 * Machine time of several operations as one call reports it: the first start, how long they ran in
 * all, and how long the machine took to start and set up for them.
 */
export const totalMachineTime = (times: ReadonlyArray<MachineTime>): MachineTime | undefined => {
	if (times.length === 0) {
		return undefined
	}
	const setup = times.reduce((total, { setup_ms }) => total + (setup_ms ?? 0), 0)
	const startedAt = Math.min(...times.map(({ started_at }) => Date.parse(started_at)))
	const endedAt = Math.max(
		...times.map(
			({ started_at, duration_ms, setup_ms = 0 }) =>
				Date.parse(started_at) + setup_ms + duration_ms,
		),
	)
	return {
		started_at: new Date(startedAt).toISOString(),
		// Operations may run side by side: together they use no more time than passed.
		duration_ms: Math.min(
			times.reduce((total, { duration_ms }) => total + duration_ms, 0),
			endedAt - startedAt,
		),
		...(setup > 0 ? { setup_ms: setup } : {}),
	}
}

/** Puts machine time into a result's details, where `machineTimeIn` reads it. */
export const withMachineTime = (
	details: ToolExecutionResult["details"],
	machine: MachineTime,
): NonNullable<ToolExecutionResult["details"]> => ({
	...(typeof details === "object" && details !== null && !Array.isArray(details) ? details : {}),
	[MACHINE_TIME_KEY]: machine,
})

const OUTPUT_CUT_KEY = "checkfu_output_cut"

/** Whether a workspace tool reported in its result's details that it left part of its output out. */
export const outputCutIn = (details: unknown): boolean =>
	Predicate.hasProperty(details, OUTPUT_CUT_KEY) && details[OUTPUT_CUT_KEY] === true

const SUBAGENT_SESSION_KEY = "checkfu_subagent_session"

/** The session a subagent call's result says it started, if any. */
export const subagentSessionIn = (details: unknown): string | undefined =>
	Predicate.hasProperty(details, SUBAGENT_SESSION_KEY) &&
	typeof details[SUBAGENT_SESSION_KEY] === "string"
		? details[SUBAGENT_SESSION_KEY]
		: undefined

const INTERRUPTED: ToolExecutionResult = {
	output: [{ type: "text", text: "The turn was interrupted before this call ran." }],
	isError: true,
}

export const piWorkspaceExtension = (
	tools: ReadonlyArray<WorkspaceTool>,
	prompt: string | undefined,
	run: (
		call: WorkspaceToolCall,
		signal: AbortSignal | undefined,
		taskId: number,
	) => Promise<WorkspaceToolResult>,
): Extension => ({
	name: WORKSPACE_EXTENSION,
	sections: [
		{
			key: "workspace",
			render: ({ agent }) => (agent.tools.some(({ name }) => name === "bash") ? prompt : undefined),
		},
	],
	tools: tools.map((tool): ToolRegistration => ({
		name: tool.name,
		description: tool.description,
		parameters: tool.parameters,
		...(tool.constrainedSampling === undefined
			? {}
			: { constrainedSampling: tool.constrainedSampling }),
		replay: REPLAY_SAFE_WORKSPACE_TOOLS.has(tool.name) ? "safe" : "unsafe",
		outputLimits: workspaceOutputLimits(tool.name),
		execute: async (args, api, context) => {
			if (context.abortSignal?.aborted === true) {
				return INTERRUPTED
			}
			const { content, isError, machine, subagentSessionId, truncated } = await run(
				{ id: api.callId, name: tool.name, arguments: args },
				context.abortSignal,
				api.taskId,
			)
			const reported = {
				...(truncated === true ? { [OUTPUT_CUT_KEY]: true } : {}),
				...(subagentSessionId === undefined ? {} : { [SUBAGENT_SESSION_KEY]: subagentSessionId }),
			}
			const details = machine === undefined ? reported : withMachineTime(reported, machine)
			return {
				output: content,
				isError,
				...(Object.keys(details).length === 0 ? {} : { details }),
			}
		},
	})),
})
