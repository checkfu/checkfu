import { connectorRules } from "@checkfu/pi/session-protocol"
import { canonicalJson } from "@checkfu/sdk/CanonicalJson"
import type {
	AgentTool,
	AutomationGraph,
	AutomationScriptTools,
	McpServer,
	McpServerCredential,
} from "@checkfu/sdk/Schemas"
import { isSessionAutomationAddress } from "./SessionAutomationConnector.ts"

type ScriptTool = (typeof AutomationScriptTools.Type)[string]
type SessionToolConfiguration = {
	readonly mcp_servers: ReadonlyArray<McpServer>
	readonly tools: ReadonlyArray<AgentTool>
}

const autoAllows = (
	toolset: Extract<AgentTool, { type: "mcp_toolset" | "openapi_toolset" }>,
	name: string,
): boolean => {
	const { exact: named, rule } = connectorRules(toolset.configs, name)
	return (
		(named?.enabled ?? toolset.default_config?.enabled) !== false &&
		(rule?.permission_policy?.type ?? toolset.default_config?.permission_policy?.type) ===
			"always_allow"
	)
}

const normalize = (url: string) => (URL.canParse(url) ? new URL(url).href : url)

const configuredFor = (
	configuration: SessionToolConfiguration,
	credential: McpServerCredential,
	declared: ScriptTool,
): boolean => {
	const target = declared.target
	const name = credential.mcp_server_name
	if (target.type === "mcp") {
		const server = configuration.mcp_servers.find((item) => item.name === name)
		if (server === undefined || normalize(server.url) !== normalize(target.url)) {
			return false
		}
		const toolset = configuration.tools.find(
			(item) => item.type === "mcp_toolset" && item.mcp_server_name === name,
		)
		return toolset?.type === "mcp_toolset" && autoAllows(toolset, target.name)
	}
	const toolset = configuration.tools.find(
		(item) => item.type === "openapi_toolset" && item.name === name,
	)
	return (
		toolset?.type === "openapi_toolset" &&
		normalize(toolset.base_url) === normalize(target.url) &&
		autoAllows(toolset, target.operation.name) &&
		toolset.operations.some(
			(operation) => canonicalJson(operation) === canonicalJson(target.operation),
		)
	)
}

const mayRepeat = (target: ScriptTool["target"]) =>
	target.type === "openapi" &&
	(target.operation.method === "get" || target.operation.method === "head")

const automationResources = ["automations", "automation_runs"]

const decodePathSegment = (segment: string): string => {
	try {
		return decodeURIComponent(segment)
	} catch {
		return segment
	}
}

const couldNameSegment = (segment: string, name: string): boolean => {
	const [prefix = "", ...literalParts] = segment.split(/\{[^{}]*\}/u)
	if (literalParts.length === 0) {
		return segment === name
	}
	return name.startsWith(prefix) && name.endsWith(literalParts.at(-1) ?? "")
}

const canAddressAutomation = (url: string, operationPath: string): boolean => {
	const basePath = URL.canParse(url) ? new URL(url).pathname.replace(/\/+$/u, "") : ""
	const segments = (basePath + operationPath).split("/").slice(1).map(decodePathSegment)
	return segments.some(
		(segment, index) =>
			(segment === "v1" || (index === 0 && couldNameSegment(segment, "v1"))) &&
			automationResources.some((name) => couldNameSegment(segments[index + 1] ?? "", name)),
	)
}

const targetsAutomationService = (target: ScriptTool["target"]) =>
	isSessionAutomationAddress(target.url) ||
	(target.type === "mcp"
		? target.name.startsWith("automations_") || target.name.startsWith("automationRuns_")
		: canAddressAutomation(target.url, target.operation.path))

const declarationIsAllowed = (
	declared: ScriptTool,
	agent: SessionToolConfiguration,
	effective: SessionToolConfiguration,
	binding: McpServerCredential,
) =>
	binding.vault_id === declared.vault_id &&
	binding.credential_id === declared.credential_id &&
	configuredFor(agent, binding, declared) &&
	configuredFor(effective, binding, declared)

export const sessionAutomationScriptTool = (
	agent: SessionToolConfiguration,
	effective: SessionToolConfiguration,
	binding: McpServerCredential,
	name: string,
): ScriptTool | undefined => {
	const serverName = binding.mcp_server_name
	const vault_id = binding.vault_id
	if (vault_id === undefined) {
		return undefined
	}
	const server = effective.mcp_servers.find((entry) => entry.name === serverName)
	const toolset = effective.tools.find(
		(tool) => tool.type === "openapi_toolset" && tool.name === serverName,
	)
	const operation =
		toolset?.type === "openapi_toolset"
			? toolset.operations.find((entry) => entry.name === name)
			: undefined
	const target: ScriptTool["target"] | undefined =
		server !== undefined
			? { type: "mcp", url: server.url, name }
			: toolset?.type !== "openapi_toolset" || operation === undefined
				? undefined
				: { type: "openapi", url: toolset.base_url, operation }
	if (target === undefined || targetsAutomationService(target)) {
		return undefined
	}
	const declared = { target, vault_id, credential_id: binding.credential_id }
	return declarationIsAllowed(declared, agent, effective, binding) ? declared : undefined
}

export const sessionAutomationToolProblems = (
	graph: AutomationGraph,
	agent: SessionToolConfiguration,
	effective: SessionToolConfiguration,
	credentials: ReadonlyArray<McpServerCredential>,
): ReadonlyArray<string> => {
	const problems: Array<string> = []
	for (const [id, node] of Object.entries(graph.nodes)) {
		if (node.type !== "code") {
			continue
		}
		for (const [name, declared] of Object.entries(node.tools ?? {})) {
			if (targetsAutomationService(declared.target)) {
				problems.push(`${id}: "${name}" cannot access Automations from a follow-up script.`)
				continue
			}
			const eligible = credentials.some((binding) =>
				declarationIsAllowed(declared, agent, effective, binding),
			)
			if (!eligible) {
				problems.push(
					`${id}: "${name}" must use an automatically allowed Agent tool with the Session's Vault credential.`,
				)
			}
			if (declared.idempotent === true && !mayRepeat(declared.target)) {
				problems.push(`${id}: "${name}" can repeat only a GET or HEAD operation.`)
			}
		}
	}
	return problems
}
