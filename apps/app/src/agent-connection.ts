import { scopedCredentialAuth } from "@checkfu/sdk/CredentialRepresentation"
import { matchesBinding, parsedUrl } from "@checkfu/sdk/CredentialTargetUrl"
import { MAX_MCP_SERVER_URL_LENGTH, MAX_MCP_SERVERS } from "@checkfu/sdk/Schemas"
import { Command, Query } from "effect/ui"
import { Effect, Option, Schema } from "effect"
import { newServer } from "./agent-draft.ts"
import type { AgentDraft } from "./agent-draft.ts"
import { AgentTestAccount } from "./agent-test-setup.ts"
import { ApiError, checkfu } from "./api.ts"
import { CollectionError, collectionError } from "./effect-ui/Collection.ts"
import { hrefWith } from "./effect-ui/Navigation.ts"
import { mcpConnectors } from "./mcp-connectors.ts"
import { canonicalServerUrl } from "./mcp-url.ts"

const ResourceId = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,128}$/u))

export const AgentConnection = Schema.Struct({
	vault_id: ResourceId,
	credential_id: ResourceId,
	server_url: Schema.String.check(Schema.isMaxLength(MAX_MCP_SERVER_URL_LENGTH)),
})
export type AgentConnection = typeof AgentConnection.Type

const AgentConnectionLookup = Schema.Struct({
	...AgentConnection.fields,
	// Preview refreshes must leave the handoff editor mounted.
	context: Schema.optionalKey(Schema.Literal("preview")),
})

const decodeConnection = Schema.decodeUnknownOption(AgentConnection)

export function parseAgentConnection(raw: string | undefined): AgentConnection | undefined {
	if (raw === undefined || raw.length > 4096) {
		return undefined
	}
	try {
		const connection = Option.getOrUndefined(decodeConnection(JSON.parse(raw)))
		return connection === undefined ||
			parsedUrl(connection.server_url, false) === undefined ||
			connection.server_url.includes("#")
			? undefined
			: connection
	} catch {
		return undefined
	}
}

export const agentConnectionPath = (connection: AgentConnection, agentId?: string) =>
	hrefWith(agentId === undefined ? "/agents/new" : `/agents/${encodeURIComponent(agentId)}`, {
		connection: JSON.stringify(connection),
	})

export const agentConnectionUnavailable =
	"This account is unavailable for the chosen server. Check it in its Vault."

export class ResolveAgentConnection extends Query.Service<ResolveAgentConnection>()(
	"dashboard/ResolveAgentConnection",
	{
		args: AgentConnectionLookup,
		success: Schema.NullOr(AgentTestAccount),
		error: CollectionError,
		staleTime: 0,
	},
) {
	static readonly layer = this.toLayer((connection) =>
		Effect.tryPromise({
			try: async (signal) => {
				const { vault_id, credential_id, server_url } = connection
				try {
					const [vault, credential] = await Promise.all([
						checkfu.vaults.retrieve(vault_id, signal),
						checkfu.vaults.credentials.retrieve(vault_id, credential_id, signal),
					])
					return vault.archived_at === null &&
						credential.vault_id === vault_id &&
						credential.custody === "held" &&
						credential.archived_at === null &&
						matchesBinding(scopedCredentialAuth(credential.auth).scope, server_url)
						? {
								...connection,
								vault_name: vault.display_name,
								display_name: credential.display_name || credential.id,
							}
						: null
				} catch (error) {
					if (error instanceof ApiError && error.status === 404) {
						return null
					}
					throw error
				}
			},
			catch: collectionError,
		}),
	)
}

export class ReloadAgentConnection extends Command.Service<ReloadAgentConnection>()(
	"dashboard/ReloadAgentConnection",
	{
		args: AgentConnectionLookup,
		invalidates: (args) => [ResolveAgentConnection.entry(args)],
	},
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export function prepareAgentConnection(draft: AgentDraft, account: typeof AgentTestAccount.Type) {
	const url = canonicalServerUrl(account.server_url)
	const matching = draft.servers.filter((server) => canonicalServerUrl(server.url) === url)
	if (matching.length > 1) {
		return {
			error:
				"This endpoint has multiple server names. Select the account in the server row you want to test.",
		} as const
	}
	const saved = matching[0]
	if (saved !== undefined) {
		return {
			draft,
			row: saved.row,
			savedName: saved.name,
			account: { ...account, server_url: saved.url },
		} as const
	}
	if (draft.servers.length >= MAX_MCP_SERVERS || url === undefined) {
		return { error: "Remove a server before adding this connection." } as const
	}
	const baseName = mcpConnectors.find(([, entry]) => entry.mcp.url === url)?.[0] ?? "tools"
	const usedNames = new Set(draft.servers.map(({ name }) => name.trim()))
	let name = baseName
	for (let suffix = 2; usedNames.has(name); suffix += 1) {
		name = `${baseName}-${suffix}`
	}
	const server = {
		...newServer(),
		row: `new:connection:${account.credential_id}`,
		name,
		url,
		fallback: "always_ask" as const,
	}
	const next: AgentDraft = { ...draft, servers: [...draft.servers, server] }
	return {
		draft: next,
		row: server.row,
		account: { ...account, server_url: server.url },
	} as const
}
