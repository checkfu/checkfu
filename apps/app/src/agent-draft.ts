import type { AgentHarness, ProviderCredentialId, ResourceMetadata } from "@checkfu/sdk/Schemas"
import { canonicalProjectJson } from "@checkfu/authoring/project"
import {
	DEFAULT_AGENT_HARNESS,
	isAgentHarness,
	normalizeAgentCreateBody,
} from "@checkfu/sdk/AgentInput"
import type { AgentToolInput, CreateAgentBody } from "@checkfu/sdk/Api"
import type { JsonAgent } from "@checkfu/sdk/client"
import { parseJsonObject } from "./json-boundary.ts"

type InputSchema = Extract<
	NonNullable<CreateAgentBody["tools"]>[number],
	{ readonly type: "custom" }
>["input_schema"]

export type Policy = "always_allow" | "always_ask"

export const isPolicy = (value: string): value is Policy =>
	value === "always_allow" || value === "always_ask"

type StoredToolset = Extract<JsonAgent["tools"][number], { readonly type: "mcp_toolset" }>
export type StoredCustomTool = Extract<JsonAgent["tools"][number], { readonly type: "custom" }>
type OpenApiTool = Extract<AgentToolInput, { readonly type: "openapi_toolset" }>

const schemaText = (schema: unknown): string => JSON.stringify(schema, null, 2)

interface ToolOverride {
	readonly name: string
	readonly policy: Policy | ""
	readonly enabled?: boolean | undefined
	readonly savedName?: string
}

export interface ServerDraft {
	readonly row: string
	readonly name: string
	readonly nameEdited: boolean
	readonly url: string
	readonly fallback: Policy | ""
	readonly defaultEnabled?: boolean | undefined
	readonly overrides: ReadonlyArray<ToolOverride>
	readonly stored: StoredToolset | undefined
	readonly savedUrl?: string
}

export interface CustomToolDraft {
	readonly name: string
	readonly description: string
	readonly schema: string
	readonly stored?: StoredCustomTool
	readonly savedDescription?: string | undefined
}

export interface AgentDraft {
	readonly name: string
	readonly harness: AgentHarness | ""
	readonly repliesOnly: boolean
	readonly model: string
	readonly modelCredential?: ProviderCredentialId | null | undefined
	readonly system: string | null
	readonly description: string | null
	readonly metadata?: ResourceMetadata | undefined
	readonly servers: ReadonlyArray<ServerDraft>
	readonly customTools: ReadonlyArray<CustomToolDraft>
	readonly apis?: ReadonlyArray<OpenApiTool>
	readonly toolOrder: ReadonlyArray<string>
	readonly savedName?: string | undefined
	readonly savedModel?: string | undefined
}

export const emptyDraft: AgentDraft = {
	name: "",
	harness: DEFAULT_AGENT_HARNESS,
	repliesOnly: false,
	model: "",
	system: null,
	description: null,
	servers: [],
	customTools: [],
	toolOrder: [],
}

export const same = (a: unknown, b: unknown): boolean =>
	canonicalProjectJson(a) === canonicalProjectJson(b)

const savedRow = (name: string): string => `saved:${name}`

export const toolKey = (
	tool: JsonAgent["tools"][number] | NonNullable<CreateAgentBody["tools"]>[number],
): string =>
	tool.type === "custom"
		? `custom:${tool.name}`
		: tool.type === "openapi_toolset"
			? `openapi:${tool.name}`
			: `mcp:${tool.mcp_server_name}`

export const newServer = (): ServerDraft => ({
	row: `new:${crypto.randomUUID()}`,
	name: "",
	nameEdited: false,
	url: "",
	fallback: "",
	overrides: [],
	stored: undefined,
})

const settingsOf = (toolset: StoredToolset | undefined) => ({
	fallback: toolset?.default_config?.permission_policy?.type ?? ("" as const),
	defaultEnabled: toolset?.default_config?.enabled,
	overrides: (toolset?.configs ?? []).map((config): ToolOverride => ({
		name: config.name,
		policy: config.permission_policy?.type ?? "",
		enabled: config.enabled,
		savedName: config.name,
	})),
})

export const withServer = (draft: AgentDraft, next: ServerDraft): AgentDraft => ({
	...draft,
	servers: draft.servers.map((server) => (server.row === next.row ? next : server)),
})

export const withoutServer = (draft: AgentDraft, row: string): AgentDraft => ({
	...draft,
	servers: draft.servers.filter((server) => server.row !== row),
})

export const draftOf = ({
	harness = DEFAULT_AGENT_HARNESS,
	...input
}: Omit<CreateAgentBody, "harness"> & { readonly harness?: string | undefined }): AgentDraft => {
	const agent = normalizeAgentCreateBody(input)
	return {
		name: agent.name,
		harness: isAgentHarness(harness) ? harness : "",
		repliesOnly: agent.replies_only === true,
		model: agent.model.id,
		...(agent.model.provider_credential_id === undefined
			? {}
			: { modelCredential: agent.model.provider_credential_id }),
		savedName: agent.name,
		savedModel: agent.model.id,
		toolOrder: (agent.tools ?? []).map(toolKey),
		system: agent.system,
		description: agent.description,
		...(input.metadata === undefined ? {} : { metadata: input.metadata }),
		servers: (agent.mcp_servers ?? []).map(({ name, url }) => {
			const toolset = (agent.tools ?? []).flatMap((tool) =>
				tool.type === "mcp_toolset" && tool.mcp_server_name === name ? [tool] : [],
			)[0]
			return {
				row: savedRow(name),
				name,
				nameEdited: true,
				url,
				savedUrl: url,
				...settingsOf(toolset),
				stored: toolset,
			}
		}),
		apis: (agent.tools ?? []).filter((tool) => tool.type === "openapi_toolset"),
		customTools: (agent.tools ?? []).flatMap((tool) =>
			tool.type === "custom"
				? [
						{
							name: tool.name,
							description: tool.description,
							schema: schemaText(tool.input_schema),
							stored: tool,
						},
					]
				: [],
		),
	}
}

const SERVER_NAME = /^[A-Za-z0-9-]+(?:_[A-Za-z0-9-]+)*$/u
const CUSTOM_TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/u

export const parseSchema = (text: string): InputSchema | undefined =>
	parseJsonObject<InputSchema>(text)

export interface DraftProblems {
	readonly servers: ReadonlyMap<number, string>
	readonly customTools: ReadonlyMap<number, string>
}

export const duplicates = (names: ReadonlyArray<string>, index: number): boolean =>
	names.indexOf(names[index] ?? "") !== index

export const problemsOf = (draft: AgentDraft): DraftProblems => {
	const serverNames = draft.servers.map((server) => server.name.trim())
	const toolNames = draft.customTools.map((tool) => tool.name.trim())
	const servers = new Map<number, string>()
	draft.servers.forEach((server, index) => {
		const name = serverNames[index] ?? ""
		if (name.length > 32 || !SERVER_NAME.test(name)) {
			servers.set(
				index,
				"Use up to 32 letters, digits, hyphens and single underscores, not starting or ending with an underscore.",
			)
		} else if (duplicates(serverNames, index)) {
			servers.set(index, `Another server is already named ${name}.`)
		} else if (server.url.trim() === "") {
			servers.set(index, "Give the server's URL.")
		} else if (server.overrides.some((override) => override.name === "")) {
			servers.set(index, "Name each tool you set a permission for.")
		} else if (new Set(server.overrides.map(({ name }) => name)).size !== server.overrides.length) {
			servers.set(index, "Set at most one permission for each tool.")
		}
	})
	const customTools = new Map<number, string>()
	draft.customTools.forEach((tool, index) => {
		if (!CUSTOM_TOOL_NAME.test(toolNames[index] ?? "")) {
			customTools.set(index, "Use 1 to 64 letters, digits, underscores or hyphens.")
		} else if (duplicates(toolNames, index)) {
			customTools.set(index, `Another custom tool is already named ${toolNames[index]}.`)
		} else if (tool.description.trim() === "") {
			customTools.set(index, "Describe what the tool does; the model reads it.")
		} else if (parseSchema(tool.schema) === undefined) {
			customTools.set(index, "The input schema must be a JSON object.")
		} else if (parseSchema(tool.schema)?.["type"] !== "object") {
			customTools.set(index, 'The input schema must have "type": "object".')
		}
	})
	return { servers, customTools }
}

export const hasProblems = (problems: DraftProblems): boolean =>
	problems.servers.size > 0 || problems.customTools.size > 0

export const exactOrTrimmed = (value: string, saved: string | undefined): string =>
	value === saved ? value : value.trim()

export const serverOf = (server: ServerDraft, preserveSaved: boolean) => ({
	type: "url" as const,
	name: server.name.trim(),
	url: exactOrTrimmed(server.url, preserveSaved ? server.savedUrl : undefined),
})

const permissionConfig = (policy: Policy | "", enabled: boolean | undefined) => ({
	...(policy === "" ? {} : { permission_policy: { type: policy } }),
	...(enabled === undefined ? {} : { enabled }),
})

export const toolsetOf = (server: ServerDraft, preserveEmpty: boolean) => {
	const name = server.name.trim()
	const settings = {
		fallback: server.fallback,
		defaultEnabled: server.defaultEnabled,
		overrides: server.overrides,
	}
	const hasDefault = server.fallback !== "" || server.defaultEnabled !== undefined
	const empty = !hasDefault && server.overrides.length === 0
	if (
		server.stored !== undefined &&
		(preserveEmpty || !empty) &&
		same(settings, settingsOf(server.stored))
	) {
		return [{ ...server.stored, mcp_server_name: name }]
	}
	if (empty) {
		return []
	}
	return [
		{
			type: "mcp_toolset" as const,
			mcp_server_name: name,
			...(hasDefault
				? { default_config: permissionConfig(server.fallback, server.defaultEnabled) }
				: {}),
			...(server.overrides.length === 0
				? {}
				: {
						configs: server.overrides.map(({ name, policy, enabled }) => ({
							name,
							...permissionConfig(policy, enabled),
						})),
					}),
		},
	]
}

export const customToolOf = (tool: CustomToolDraft): StoredCustomTool => ({
	type: "custom",
	name: tool.name === tool.stored?.name ? tool.name : tool.name.trim(),
	description: exactOrTrimmed(tool.description, tool.savedDescription ?? tool.stored?.description),
	input_schema: parseSchema(tool.schema) ?? {},
})
