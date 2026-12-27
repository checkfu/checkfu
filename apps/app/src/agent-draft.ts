import type {
	AgentEffort,
	AgentGitIdentity,
	ProviderCredentialId,
	ResourceMetadata,
} from "@checkfu/sdk/Schemas"
import { normalizeAgentCreateBody } from "@checkfu/sdk/AgentInput"
import type { AgentToolInput, CreateAgentBody } from "@checkfu/sdk/Api"
import { canonicalJson } from "@checkfu/sdk/CanonicalJson"
import type { JsonAgent } from "@checkfu/sdk/client"
import { pick } from "effect/Struct"
import { is, JsonObject } from "effect/Schema"
import { isOtherTool } from "./agent-tool-kinds.ts"
import type { OtherTool } from "./agent-tool-kinds.ts"

export type Policy = "always_allow" | "always_ask" | "allow_read_only"

export const isPolicy = (value: string): value is Policy =>
	value === "always_allow" || value === "always_ask" || value === "allow_read_only"

type StoredToolset = Extract<JsonAgent["tools"][number], { readonly type: "mcp_toolset" }>
type StoredCustomTool = Extract<JsonAgent["tools"][number], { readonly type: "custom" }>
type OpenApiTool = Extract<AgentToolInput, { readonly type: "openapi_toolset" }>
type BuiltinToolset = Extract<AgentToolInput, { readonly type: "agent_toolset" }>
const otherToolKey = (tool: { readonly type: string }): string => tool.type

const schemaText = (schema: unknown): string => JSON.stringify(schema, null, 2)

export interface ToolOverride {
	readonly name: string
	readonly policy: Policy | ""
	readonly enabled?: boolean | undefined
	readonly savedName?: string
	readonly match?: "prefix" | "exclude"
	readonly idempotent?: boolean
}

export interface ServerDraft {
	readonly row: string
	readonly name: string
	readonly nameEdited: boolean
	readonly url: string
	readonly fallback: Policy | ""
	readonly defaultEnabled?: boolean | undefined
	readonly defaultIdempotent?: boolean
	readonly overrides: ReadonlyArray<ToolOverride>
	readonly stored: StoredToolset | undefined
	readonly savedUrl?: string
	readonly sendCallerToken?: boolean
}

export interface CustomToolDraft {
	readonly name: string
	readonly description: string
	readonly schema: string
	readonly stored?: StoredCustomTool
	readonly savedDescription?: string | undefined
}

/** The commit author fields as typed; both empty means the agent commits with the default identity. */
interface GitIdentityDraft {
	readonly name: string
	readonly email: string
}

export const settingKeys = [
	"default_model_spend_limit_micro_usd",
	"turn_timeout_seconds",
	"stream_idle_timeout_seconds",
	"requires_action_timeout_seconds",
	"max_identical_tool_calls",
	"max_tool_calls_per_turn",
	"memory_stores",
	"handoff_tools",
	"skills",
	"subagents",
] as const

type Settings = Pick<CreateAgentBody, (typeof settingKeys)[number]>
export const settingsOfAgent = (agent: Settings): Settings => pick(agent, settingKeys)

export interface AgentDraft extends Settings {
	readonly name: string
	readonly repliesOnly: boolean
	readonly model: string
	readonly modelFallbacks?: JsonAgent["model"]["fallbacks"]
	readonly modelEffort?: AgentEffort | null | undefined
	readonly modelCredential?: ProviderCredentialId | null | undefined
	readonly system: string | null
	readonly description: string | null
	readonly gitIdentity?: GitIdentityDraft | undefined
	readonly metadata?: ResourceMetadata | undefined
	readonly servers: ReadonlyArray<ServerDraft>
	readonly customTools: ReadonlyArray<CustomToolDraft>
	readonly apis?: ReadonlyArray<OpenApiTool>
	readonly builtins?: BuiltinToolset
	readonly otherTools?: ReadonlyArray<OtherTool>
	readonly toolOrder: ReadonlyArray<string>
	readonly savedName?: string | undefined
	readonly savedModel?: string | undefined
}

export const modelArgs = (
	{ draft }: { readonly draft: AgentDraft },
	search = draft.model.trim(),
) => ({ search })

export const emptyDraft: AgentDraft = {
	name: "",
	repliesOnly: false,
	model: "",
	system: null,
	description: null,
	servers: [],
	customTools: [],
	toolOrder: [],
}

export const workspaceToolIssue = ({ builtins, repliesOnly }: AgentDraft) =>
	builtins !== undefined && repliesOnly
		? "Reset workspace tools or turn off Replies only before saving."
		: null

export const same = (a: unknown, b: unknown): boolean => canonicalJson(a) === canonicalJson(b)

const savedRow = (name: string): string => `saved:${name}`

export const toolKey = (
	tool:
		| { readonly type: "custom" | "openapi_toolset"; readonly name: string }
		| { readonly type: "mcp_toolset"; readonly mcp_server_name: string }
		| { readonly type: "agent_toolset" }
		| OtherTool,
): string =>
	tool.type === "agent_toolset"
		? "builtin"
		: tool.type === "mcp_toolset"
			? `mcp:${tool.mcp_server_name}`
			: tool.type === "openapi_toolset" || tool.type === "custom"
				? `${tool.type === "openapi_toolset" ? "openapi" : "custom"}:${tool.name}`
				: otherToolKey(tool)

export const newServer = (): ServerDraft => ({
	row: `new:${crypto.randomUUID()}`,
	name: "",
	nameEdited: false,
	url: "",
	fallback: "",
	overrides: [],
	stored: undefined,
})

const draftPolicy = (type: string | undefined): Policy | "" =>
	type !== undefined && isPolicy(type) ? type : ""

const settingsOf = (toolset: StoredToolset | undefined) => ({
	fallback: draftPolicy(toolset?.default_config?.permission_policy?.type),
	defaultEnabled: toolset?.default_config?.enabled,
	...(toolset?.default_config?.idempotent === undefined
		? {}
		: { defaultIdempotent: toolset.default_config.idempotent }),
	overrides: (toolset?.configs ?? []).map((config): ToolOverride => ({
		name: config.name,
		policy: draftPolicy(config.permission_policy?.type),
		enabled: config.enabled,
		savedName: config.name,
		...(config.match === undefined ? {} : { match: config.match }),
		...(config.idempotent === undefined ? {} : { idempotent: config.idempotent }),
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

export const draftOf = (input: Omit<CreateAgentBody, "harness">): AgentDraft => {
	const agent = normalizeAgentCreateBody(input)
	const builtins = (agent.tools ?? []).find(
		(tool): tool is BuiltinToolset => tool.type === "agent_toolset",
	)
	const otherTools = (agent.tools ?? []).filter(isOtherTool)
	return {
		name: agent.name,
		repliesOnly: agent.replies_only === true,
		model: agent.model.id,
		...(agent.model.fallbacks === undefined ? {} : { modelFallbacks: agent.model.fallbacks }),
		...(agent.model.effort === undefined ? {} : { modelEffort: agent.model.effort }),
		...(agent.model.provider_credential_id === undefined
			? {}
			: { modelCredential: agent.model.provider_credential_id }),
		savedName: agent.name,
		savedModel: agent.model.id,
		toolOrder: (agent.tools ?? []).map(toolKey),
		system: agent.system,
		description: agent.description,
		...(agent.git_identity === undefined ? {} : { gitIdentity: agent.git_identity }),
		...(input.metadata === undefined || Object.keys(input.metadata).length === 0
			? {}
			: { metadata: input.metadata }),
		servers: (agent.mcp_servers ?? []).map(({ name, url, send_caller_token }) => {
			const toolset = (agent.tools ?? []).flatMap((tool) =>
				tool.type === "mcp_toolset" && tool.mcp_server_name === name ? [tool] : [],
			)[0]
			return {
				row: savedRow(name),
				name,
				nameEdited: true,
				url,
				savedUrl: url,
				...(send_caller_token === undefined ? {} : { sendCallerToken: send_caller_token }),
				...settingsOf(toolset),
				stored: toolset,
			}
		}),
		apis: (agent.tools ?? []).filter((tool) => tool.type === "openapi_toolset"),
		...settingsOfAgent(agent),
		...(builtins === undefined ? {} : { builtins }),
		...(otherTools.length === 0 ? {} : { otherTools }),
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

type InputSchema = Extract<
	NonNullable<CreateAgentBody["tools"]>[number],
	{ readonly type: "custom" }
>["input_schema"]

const isJsonObject = is(JsonObject)

/** Names a member that an object in the text holds twice. */
export type DuplicateCheck = (text: string) => string | undefined

export const parseCustomToolSchema = (
	text: string,
	duplicateMember: DuplicateCheck | undefined,
): { schema: InputSchema } | { error: string } => {
	const objectError = "The input schema must be a JSON object."
	try {
		const duplicate = duplicateMember?.(text)
		if (duplicate !== undefined) {
			return { error: duplicate }
		}
		const schema: unknown = JSON.parse(text)
		if (typeof schema !== "object" || schema === null || Array.isArray(schema)) {
			return { error: objectError }
		}
		if (!isJsonObject(schema)) {
			return { error: "The input schema must contain only finite numbers." }
		}
		if (schema["type"] !== "object") {
			return { error: 'The input schema must have "type": "object".' }
		}
		return { schema }
	} catch {
		return { error: objectError }
	}
}

export interface CustomToolProblem {
	readonly field: "name" | "description" | "schema"
	readonly message: string
}

export interface ServerProblem {
	readonly field: "name" | "url" | "rule"
	readonly message: string
	/** The place of the rule, when `field` is `rule`. */
	readonly rule?: number
}

export interface DraftProblems {
	readonly servers: ReadonlyMap<number, ServerProblem>
	readonly customTools: ReadonlyMap<number, CustomToolProblem>
}

export const duplicates = (names: ReadonlyArray<string>, index: number): boolean =>
	names.indexOf(names[index] ?? "") !== index

export const problemsOf = (
	draft: AgentDraft,
	duplicateMember: DuplicateCheck | undefined,
): DraftProblems => {
	const serverNames = draft.servers.map((server) => server.name.trim())
	const toolNames = draft.customTools.map((tool) => tool.name.trim())
	const servers = new Map<number, ServerProblem>()
	draft.servers.forEach((server, index) => {
		const name = serverNames[index] ?? ""
		const rules = server.overrides.map((override) => override.name)
		const unnamed = rules.indexOf("")
		const keys = server.overrides.map(({ match, name }) => (match ?? "exact") + ":" + name)
		const repeated = keys.findIndex((_, rule) => duplicates(keys, rule))
		if (name.length > 32 || !SERVER_NAME.test(name)) {
			servers.set(index, {
				field: "name",
				message:
					"Use up to 32 letters, digits, hyphens and single underscores, not starting or ending with an underscore.",
			})
		} else if (duplicates(serverNames, index)) {
			servers.set(index, { field: "name", message: `Another server is already named ${name}.` })
		} else if (server.url.trim() === "") {
			servers.set(index, { field: "url", message: "Give the server's URL." })
		} else if (unnamed !== -1) {
			servers.set(index, {
				field: "rule",
				rule: unnamed,
				message: "Name each tool you set a permission for.",
			})
		} else if (repeated !== -1) {
			servers.set(index, {
				field: "rule",
				rule: repeated,
				message: "Set at most one permission for each tool.",
			})
		}
	})
	const customTools = new Map<number, CustomToolProblem>()
	draft.customTools.forEach((tool, index) => {
		const name = toolNames[index] ?? ""
		if (!CUSTOM_TOOL_NAME.test(name)) {
			customTools.set(index, {
				field: "name",
				message: "Use 1 to 64 letters, digits, underscores or hyphens.",
			})
		} else if (duplicates(toolNames, index)) {
			customTools.set(index, {
				field: "name",
				message: `Another custom tool is already named ${name}.`,
			})
		} else if (tool.description.trim() === "") {
			customTools.set(index, {
				field: "description",
				message: "Describe what the tool does. The model reads it.",
			})
		} else {
			const parsed = parseCustomToolSchema(tool.schema, duplicateMember)
			if ("error" in parsed) {
				customTools.set(index, { field: "schema", message: parsed.error })
			}
		}
	})
	return { servers, customTools }
}

export const gitIdentityOf = ({ gitIdentity }: AgentDraft): AgentGitIdentity | null => {
	const name = gitIdentity?.name.trim() ?? ""
	const email = gitIdentity?.email.trim() ?? ""
	return name === "" && email === "" ? null : { name, email }
}

export const hasProblems = (problems: DraftProblems): boolean =>
	problems.servers.size > 0 || problems.customTools.size > 0

export const exactOrTrimmed = (value: string, saved: string | undefined): string =>
	value === saved ? value : value.trim()

export const serverOf = (server: ServerDraft, preserveSaved: boolean) => ({
	type: "url" as const,
	name: server.name.trim(),
	url: exactOrTrimmed(server.url, preserveSaved ? server.savedUrl : undefined),
	...(server.sendCallerToken === undefined || server.url !== server.savedUrl
		? {}
		: { send_caller_token: server.sendCallerToken }),
})

const permissionConfig = (
	policy: Policy | "",
	enabled: boolean | undefined,
	idempotent: boolean | undefined,
) => ({
	...(idempotent === undefined ? {} : { idempotent }),
	...(policy === "" ? {} : { permission_policy: { type: policy } }),
	...(enabled === undefined ? {} : { enabled }),
})

export const toolsetOf = (server: ServerDraft, preserveEmpty: boolean) => {
	const name = server.name.trim()
	const settings = {
		fallback: server.fallback,
		defaultEnabled: server.defaultEnabled,
		...(server.defaultIdempotent === undefined
			? {}
			: { defaultIdempotent: server.defaultIdempotent }),
		overrides: server.overrides,
	}
	const hasDefault =
		server.fallback !== "" ||
		server.defaultEnabled !== undefined ||
		server.defaultIdempotent !== undefined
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
				? {
						default_config: permissionConfig(
							server.fallback,
							server.defaultEnabled,
							server.defaultIdempotent,
						),
					}
				: {}),
			...(server.overrides.length === 0
				? {}
				: {
						configs: server.overrides.map(({ name, policy, enabled, match, idempotent }) => ({
							...(match === undefined ? {} : { match }),
							name,
							...permissionConfig(policy, enabled, idempotent),
						})),
					}),
		},
	]
}

export const customToolFieldsOf = (tool: CustomToolDraft) => ({
	type: "custom" as const,
	name: tool.name === tool.stored?.name ? tool.name : tool.name.trim(),
	description: exactOrTrimmed(tool.description, tool.savedDescription ?? tool.stored?.description),
})
