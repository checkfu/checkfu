export {
	mcpHostAllowed,
	openApiToolsets,
	McpServerBinding,
	MAX_AGENT_TOOLS_TEXT_LENGTH,
} from "@checkfu/pi/session-protocol"
import { AgentToolsText, openApiToolsets } from "@checkfu/pi/session-protocol"
import type { BuiltinTools, McpServerBinding } from "@checkfu/pi/session-protocol"
import { AgentTools, McpServerCredentials, McpServers, matchesBinding } from "@checkfu/sdk/Schemas"
import type { AgentTool, McpServer, McpServerCredential } from "@checkfu/sdk/Schemas"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import { matchVaultCredentials } from "./CredentialMatches.ts"
import type { VaultCredentialClaim } from "./CredentialMatches.ts"

export {
	AgentTool,
	AgentTools,
	CustomTool,
	OpenApiToolset,
	McpServer,
	McpServerCredential,
	McpServers,
} from "@checkfu/sdk/Schemas"

export const MAX_MCP_SERVERS_TEXT_LENGTH = 65_536
const MAX_MCP_SERVER_CREDENTIALS_TEXT_LENGTH = 16_384

const McpServersText = Schema.String.check(Schema.isMaxLength(MAX_MCP_SERVERS_TEXT_LENGTH))
const McpServerCredentialsText = Schema.String.check(
	Schema.isMaxLength(MAX_MCP_SERVER_CREDENTIALS_TEXT_LENGTH),
)

export const NO_MCP_SERVERS = "[]"
export const NO_MCP_SERVER_CREDENTIALS = "[]"
export const NO_AGENT_TOOLS = "[]"

const checkedText = <A>(list: Schema.Codec<A, string>, text: Schema.Schema<string>) => {
	const encode = Schema.encodeUnknownOption(list)
	const fits = Schema.is(text)
	return (value: A): string | undefined => Option.getOrUndefined(Option.filter(encode(value), fits))
}

const serversJson = Schema.fromJsonString(McpServers)
const credentialsJson = Schema.fromJsonString(McpServerCredentials)
const toolsJson = Schema.fromJsonString(AgentTools)
const readServers = Schema.decodeOption(serversJson)
const readCredentials = Schema.decodeOption(credentialsJson)
const readTools = Schema.decodeOption(toolsJson)

export const encodeMcpServers = checkedText(serversJson, McpServersText)
export const encodeMcpServerCredentials = checkedText(credentialsJson, McpServerCredentialsText)
export const encodeAgentTools = checkedText(toolsJson, AgentToolsText)

export const decodeAgentTools = (text: string): ReadonlyArray<AgentTool> =>
	Option.getOrElse(readTools(text), () => [])

export const decodeMcpServers = (text: string): ReadonlyArray<McpServer> =>
	Option.getOrElse(readServers(text), () => [])

export const decodeMcpServerCredentials = (
	text: string | undefined,
): ReadonlyArray<McpServerCredential> =>
	text === undefined ? [] : Option.getOrElse(readCredentials(text), () => [])

export const bindMcpServers = (
	servers: ReadonlyArray<McpServer>,
	credentials: ReadonlyArray<McpServerCredential>,
	catalog: (server: McpServer) => boolean,
): ReadonlyArray<McpServerBinding> =>
	servers.map((server) => {
		const pair = credentials.find((bound) => bound.mcp_server_name === server.name)
		return {
			name: server.name,
			url: server.url,
			credential_id: pair?.credential_id ?? null,
			vault_id: pair?.vault_id ?? null,
			catalog: catalog(server),
			...(server.send_caller_token === true ? { caller_token: true as const } : {}),
		}
	})

export const harnessTools = (tools: ReadonlyArray<AgentTool>) =>
	tools.filter((tool) => tool.type !== "agent_toolset")

const builtinConfig = (config: {
	readonly enabled?: boolean
	readonly permission_policy?: { readonly type: "always_allow" | "always_ask" }
}) => ({
	...(config.enabled === undefined ? {} : { enabled: config.enabled }),
	...(config.permission_policy === undefined ? {} : { policy: config.permission_policy.type }),
})

export const builtinToolsOf = (tools: ReadonlyArray<AgentTool>): BuiltinTools | undefined => {
	const toolset = tools.find((tool) => tool.type === "agent_toolset")
	return toolset === undefined
		? undefined
		: {
				...(toolset.prewarm === undefined ? {} : { prewarm: toolset.prewarm }),
				...(toolset.default_config === undefined
					? {}
					: { default: builtinConfig(toolset.default_config) }),
				...(toolset.configs === undefined
					? {}
					: {
							tools: Object.fromEntries(
								toolset.configs.map((config) => [config.name, builtinConfig(config)]),
							),
						}),
			}
}

export const openApiServers = (tools: ReadonlyArray<AgentTool>): ReadonlyArray<McpServer> => {
	return openApiToolsets(harnessTools(tools)).map((toolset) => ({
		type: "url",
		name: toolset.name,
		url: toolset.base_url,
		...(toolset.send_caller_token === true ? { send_caller_token: true } : {}),
	}))
}

export interface CredentialRequest {
	readonly servers: ReadonlyArray<McpServer>
	readonly apis?: ReadonlyArray<McpServer>
	readonly explicit: ReadonlyArray<{
		readonly mcp_server_name: string
		readonly credential_id: string
		readonly vault_id: string | null
		readonly match: "exact" | "prefix"
		readonly targets: ReadonlyArray<string> | null
	}>
	readonly vaults: ReadonlyArray<{
		readonly id: string
		readonly credentials: ReadonlyArray<VaultCredentialClaim>
		readonly scoped?: ReadonlyArray<{
			readonly credential_id: string
			readonly match: "exact" | "prefix"
			readonly targets: ReadonlyArray<string>
		}>
	}>
}

type CredentialRefusal =
	| {
			readonly kind: "invalid_request" | "invalid_credential"
			readonly message: string
	  }
	| {
			readonly kind: "ambiguous_credentials"
			readonly message: string
			readonly matches: ReadonlyArray<{ readonly credential_id: string; readonly vault_id: string }>
	  }

const ambiguous = (declared: string, matches: ReadonlyMap<string, string>): CredentialRefusal => ({
	kind: "ambiguous_credentials",
	message: `More than one credential matches ${declared}`,
	matches: Array.from(matches, ([credential_id, vault_id]) => ({ credential_id, vault_id })),
})

export const resolveMcpServerCredentials = ({
	servers,
	apis = [],
	explicit,
	vaults,
}: CredentialRequest): Result.Result<ReadonlyArray<McpServerCredential>, CredentialRefusal> => {
	const named = new Map<string, (typeof explicit)[number]>()
	const resolved: Array<McpServerCredential> = []
	for (const pair of explicit) {
		if (named.has(pair.mcp_server_name)) {
			return Result.fail({
				kind: "invalid_request",
				message: `mcp_server_credentials names "${pair.mcp_server_name}" more than once.`,
			})
		}
		const api = apis.find((declared) => declared.name === pair.mcp_server_name)
		const server = api ?? servers.find((declared) => declared.name === pair.mcp_server_name)
		if (server === undefined) {
			return Result.fail({
				kind: "invalid_request",
				message: `The agent has no MCP server or openapi_toolset named "${pair.mcp_server_name}".`,
			})
		}
		if (
			pair.vault_id === null ||
			pair.targets === null ||
			(api !== undefined && pair.match !== "prefix") ||
			!matchesBinding({ match: pair.match, targets: pair.targets }, server.url)
		) {
			return Result.fail({
				kind: "invalid_credential",
				message:
					api === undefined
						? `Credential ${pair.credential_id} is not an active credential for MCP server "${server.name}".`
						: `Credential ${pair.credential_id} is not an active prefix-scope credential covering ${server.url}, the base_url of openapi_toolset "${server.name}".`,
			})
		}
		named.set(pair.mcp_server_name, pair)
		if (api !== undefined) {
			resolved.push({
				mcp_server_name: api.name,
				credential_id: pair.credential_id,
				vault_id: pair.vault_id,
			})
		}
	}
	const held = new Map(vaults.map((vault) => [vault.id, vault.credentials]))
	for (const server of servers) {
		const pair = named.get(server.name)
		const matches =
			pair !== undefined && pair.vault_id !== null
				? new Map([[pair.credential_id, pair.vault_id]])
				: matchVaultCredentials(held, server.url)
		if (matches.size > 1) {
			return Result.fail(ambiguous(`MCP server "${server.name}"`, matches))
		}
		for (const [credential_id, vault_id] of matches) {
			resolved.push({ mcp_server_name: server.name, credential_id, vault_id })
		}
	}
	for (const api of apis) {
		if (named.has(api.name)) {
			continue
		}
		const matches = new Map(
			vaults.flatMap((vault) =>
				(vault.scoped ?? [])
					.filter((scope) => scope.match === "prefix" && matchesBinding(scope, api.url))
					.map((scope) => [scope.credential_id, vault.id] as const),
			),
		)
		if (matches.size > 1) {
			return Result.fail(ambiguous(`openapi_toolset "${api.name}"`, matches))
		}
		for (const [credential_id, vault_id] of matches) {
			resolved.push({ mcp_server_name: api.name, credential_id, vault_id })
		}
	}
	return Result.succeed(resolved)
}

/**
 * Credentials for servers and APIs a session opened without, matched against what its vaults
 * hold now. One that several credentials match stays unbound.
 */
export const lateMcpServerCredentials = ({
	servers,
	apis = [],
	vaults,
}: Omit<CredentialRequest, "explicit">): ReadonlyArray<McpServerCredential> =>
	[
		...servers.map((server) => ({ servers: [server], apis: [] })),
		...apis.map((api) => ({ servers: [], apis: [api] })),
	].flatMap((one) =>
		Result.getOrElse(resolveMcpServerCredentials({ ...one, explicit: [], vaults }), () => []),
	)
