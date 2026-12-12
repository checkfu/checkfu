import type { Extension, ToolExecutionResult, ToolRegistration } from "@earendil-works/pi-durable"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"
import { MachineTime } from "../Protocol/SessionFields.ts"
import { workspaceOutputLimits } from "./Tools.ts"
import type { WorkspaceTool, WorkspaceToolCall, WorkspaceToolResult } from "./Tools.ts"

export const WORKSPACE_EXTENSION = "checkfu.workspace"

export const REPLAY_SAFE_WORKSPACE_TOOLS: ReadonlySet<string> = new Set([
	"read",
	"ls",
	"find",
	"grep",
])

const MACHINE_TIME_KEY = "checkfu_machine"
const decodeMachineTime = Schema.decodeUnknownOption(MachineTime)

/** Reads the machine time a workspace tool reported in its result's details, if any. */
export const machineTimeIn = (details: unknown): MachineTime | undefined =>
	Predicate.hasProperty(details, MACHINE_TIME_KEY)
		? Option.getOrUndefined(decodeMachineTime(details[MACHINE_TIME_KEY]))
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
			const { content, isError, machine } = await run(
				{ id: api.callId, name: tool.name, arguments: args },
				context.abortSignal,
				api.taskId,
			)
			return {
				output: content,
				isError,
				...(machine === undefined ? {} : { details: { [MACHINE_TIME_KEY]: machine } }),
			}
		},
	})),
})
