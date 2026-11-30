import { decodeAgentTools } from "@checkfu/domain/Mcp/McpServers"
import type { AgentTool } from "@checkfu/domain/Mcp/McpServers"
import { compile } from "@earendil-works/pi-schema"
import { formats } from "@earendil-works/pi-schema/formats"
import type * as Schema from "effect/Schema"
import type { SessionMcp } from "../Pi/PiMcpSession.ts"
import type { McpCallOutcome } from "../Pi/PiMcpTypes.ts"
import type { HarnessTurnRequest } from "./TurnContract.ts"
import type { WorkspaceTool } from "../Workspace/WorkspaceTools.ts"
import type { HarnessToolHost, HarnessToolOutcome } from "./HarnessTools.ts"
import { toolError } from "./ToolActions.ts"
import type { ManagedTool, ManagedToolResult, makeHarnessToolActions } from "./ToolActions.ts"

const parametersOf = (schema: {
	readonly [key: string]: Schema.Json
}): WorkspaceTool["parameters"] => ({
	...schema,
	type: "object",
})

const resultOf = (outcome: McpCallOutcome): ManagedToolResult => {
	if (!outcome.ok) {
		return toolError(outcome.message)
	}
	const content = outcome.content.flatMap((part) => (part.type === "text" ? [part] : []))
	const omitted = content.length < outcome.content.length
	const truncation = omitted ? ({ truncated: true } as const) : {}
	if (content.length === 0 && outcome.structuredContent !== undefined) {
		return {
			content: [{ type: "text", text: JSON.stringify(outcome.structuredContent) }],
			isError: outcome.isError,
			...truncation,
		}
	}
	return content.length === 0 && omitted
		? toolError("This harness requires text tool results.")
		: { content, isError: outcome.isError, ...truncation }
}

interface Registration {
	readonly declaration: WorkspaceTool
	readonly policy: ManagedTool
}

export const makeManagedToolHost = (options: {
	readonly workspace: ReadonlyArray<WorkspaceTool>
	readonly executeWorkspace: HarnessToolHost["call"]
	readonly actions: ReturnType<typeof makeHarnessToolActions>
	readonly createMcp: (turn: () => number, tools: () => ReadonlyArray<AgentTool>) => SessionMcp
}): HarnessToolHost => {
	const names = new Set(options.workspace.map(({ name }) => name))
	let admitted:
		| { readonly request: HarnessTurnRequest; readonly declared: ReadonlyArray<AgentTool> }
		| undefined
	let mcp: SessionMcp | undefined
	let current:
		| { readonly operation: string; readonly catalog: Promise<ReadonlyMap<string, Registration>> }
		| undefined

	const build = async (request: HarnessTurnRequest, signal?: AbortSignal) => {
		const declared = request.tools === undefined ? [] : decodeAgentTools(request.tools)
		admitted = { request, declared }
		const tools = new Map<string, Registration>()
		for (const tool of declared) {
			if (tool.type === "custom" && !names.has(tool.name)) {
				tools.set(tool.name, {
					declaration: {
						name: tool.name,
						description: tool.description,
						parameters: parametersOf(tool.input_schema),
					},
					policy: { name: tool.name, server: "", awaits: "result" },
				})
			}
		}
		if (request.mcp === undefined) {
			return tools
		}
		const loaded = (mcp ??= options.createMcp(
			() => admitted?.request.turn ?? 0,
			() => admitted?.declared ?? [],
		))
		if (!loaded.publish(request.turn, request.mcp)) {
			throw new Error("This turn cannot publish its tool catalog.")
		}
		await loaded.discover(request.turn, signal)
		signal?.throwIfAborted()
		for (const tool of loaded.managedTools()) {
			if (names.has(tool.name) || tools.has(tool.name)) {
				continue
			}
			tools.set(tool.name, {
				declaration: {
					name: tool.name,
					description: tool.description,
					parameters: parametersOf(tool.parameters),
				},
				policy: {
					name: tool.publicName,
					server: tool.server,
					awaits: tool.permission === "ask" ? "confirmation" : null,
					execute: async (args, active) => resultOf(await tool.execute(args, active)),
				},
			})
		}
		return tools
	}

	const catalog = (request: HarnessTurnRequest, signal?: AbortSignal) => {
		if (current?.operation === request.operationId) {
			return current.catalog
		}
		const operation = request.operationId
		const loading = build(request, signal).catch((error: unknown) => {
			if (current?.operation === operation) {
				current = undefined
			}
			throw error
		})
		current = { operation, catalog: loading }
		return loading
	}

	return {
		list: async (request, signal) => [
			...options.workspace,
			...Array.from((await catalog(request, signal)).values(), ({ declaration }) => declaration),
		],
		call: async (request, call, signal) => {
			signal.throwIfAborted()
			if (names.has(call.name)) {
				return options.executeWorkspace(request, call, signal)
			}
			const target = (await catalog(request, signal)).get(call.name)
			if (
				target === undefined ||
				!compile(target.declaration.parameters, { formats }).check(call.arguments)
			) {
				return {
					kind: "result",
					result: toolError("This tool and its arguments must match the offered catalog."),
				} satisfies HarnessToolOutcome
			}
			return options.actions.invoke(request, call, target.policy, signal)
		},
	}
}
