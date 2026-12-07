import { managedModelToolConflict } from "@checkfu/harnesses/providers"
import { RESERVED_TOOL_NAMES } from "@checkfu/sdk/Api"
import type { AgentHarness, AgentModelWithCredential } from "@checkfu/sdk/Schemas"
import {
	MAX_AGENT_TOOLS_TEXT_LENGTH,
	encodeAgentTools,
	encodeMcpServers,
	harnessReady,
	harnessTools,
} from "@checkfu/domain/Mcp/McpServers"
import type { AgentTool, McpServer } from "@checkfu/domain/Mcp/McpServers"
import * as Effect from "effect/Effect"
import { reject } from "./HttpHelpers.ts"
import { CustomToolFaults } from "./ToolSchemas.ts"
import {
	allowLoopbackMcp,
	mcpAddressAllowed,
	MCP_ADDRESS_REQUIRED,
} from "../Connection/McpDestination.ts"

export const READ_ONLY_UNAVAILABLE =
	"The allow_read_only permission policy is not available yet. Use always_allow or always_ask."

export const declaredMcpServers = (servers: ReadonlyArray<McpServer>) =>
	Effect.gen(function* () {
		if (servers.length > 0) {
			const allowLoopback = yield* allowLoopbackMcp
			if (servers.some(({ url }) => !mcpAddressAllowed(url, allowLoopback))) {
				return yield* reject(400, MCP_ADDRESS_REQUIRED)
			}
		}
		const text = encodeMcpServers(servers)
		if (text === undefined) {
			return yield* reject(400, "The MCP servers are too long once their URLs are normalized.")
		}
		return { servers, text }
	})

export const toolsetsNameServers = (
	tools: ReadonlyArray<AgentTool>,
	servers: ReadonlyArray<string>,
) =>
	Effect.gen(function* () {
		for (const tool of tools) {
			if (tool.type === "mcp_toolset" && !servers.includes(tool.mcp_server_name)) {
				return yield* reject(
					400,
					`mcp_toolset names "${tool.mcp_server_name}", which is not one of the agent's MCP servers.`,
				)
			}
			if (tool.type === "openapi_toolset" && servers.includes(tool.name)) {
				return yield* reject(
					400,
					`openapi_toolset "${tool.name}" has the name of one of the agent's MCP servers; their tools would share mcp__${tool.name}__.`,
				)
			}
		}
	})

export const declaredTools = (tools: ReadonlyArray<AgentTool>, servers: ReadonlyArray<string>) =>
	Effect.gen(function* () {
		yield* toolsetsNameServers(tools, servers)
		if (!harnessReady(tools)) {
			return yield* reject(400, READ_ONLY_UNAVAILABLE)
		}
		const customTools = tools.filter((tool) => tool.type === "custom")
		if (customTools.length > 0) {
			const faults = yield* (yield* CustomToolFaults)(
				customTools.map(({ name, input_schema }) => ({ name, input_schema })),
				RESERVED_TOOL_NAMES,
			).pipe(
				Effect.catchTag("CustomToolsUncheckable", () =>
					reject(503, "The custom tools could not be checked. Try again."),
				),
			)
			for (const [index, tool] of customTools.entries()) {
				const fault = faults[index]
				if (fault !== null && fault !== undefined) {
					return yield* reject(400, `The custom tool "${tool.name}" cannot be declared: ${fault}`)
				}
			}
		}
		const text = encodeAgentTools(tools)
		if (text === undefined) {
			return yield* reject(
				400,
				`The agent's tools are more than ${MAX_AGENT_TOOLS_TEXT_LENGTH} characters of JSON.${tools.some((tool) => tool.type === "openapi_toolset") ? " Keep fewer operations of an openapi_toolset with include." : ""}`,
			)
		}
		return { tools, text }
	})

export const validateManagedModelTool = (
	harness: AgentHarness,
	model: AgentModelWithCredential,
	tools: ReadonlyArray<AgentTool>,
) => {
	const declared = harnessTools(tools)
	if (!harnessReady(declared)) {
		return reject(400, READ_ONLY_UNAVAILABLE)
	}
	const conflict = managedModelToolConflict(harness, model.id, declared)
	return conflict === null ? Effect.void : reject(400, conflict)
}

export const validateBuiltinToolset = (
	repliesOnly: boolean | undefined,
	tools: ReadonlyArray<AgentTool>,
) =>
	repliesOnly === true && tools.some((tool) => tool.type === "agent_toolset")
		? reject(
				400,
				"A replies_only agent has no built-in tools. Remove the agent_toolset entry or replies_only.",
			)
		: Effect.void
