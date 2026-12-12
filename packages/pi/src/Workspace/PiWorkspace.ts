import type { Extension, ToolExecutionResult, ToolRegistration } from "@earendil-works/pi-durable"
import { workspaceOutputLimits } from "./Tools.ts"
import type { WorkspaceTool, WorkspaceToolCall, WorkspaceToolResult } from "./Tools.ts"

export const WORKSPACE_EXTENSION = "checkfu.workspace"

export const REPLAY_SAFE_WORKSPACE_TOOLS: ReadonlySet<string> = new Set([
	"read",
	"ls",
	"find",
	"grep",
	"web_search",
	"web_fetch",
])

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
			const { content, isError } = await run(
				{ id: api.callId, name: tool.name, arguments: args },
				context.abortSignal,
				api.taskId,
			)
			return { output: content, isError }
		},
	})),
})
