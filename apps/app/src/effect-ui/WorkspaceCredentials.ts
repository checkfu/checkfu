import { matchesBinding } from "@checkfu/sdk/CredentialTargetUrl"
import { Command, Query } from "@effect/ui"
import { Effect, Schema } from "effect"
import { CollectionError, collectionError } from "./Collection.ts"
import type { Agent } from "./AgentReads.ts"
import { Explicit } from "./WorkspaceData.ts"

export const Server = Schema.Struct({
	type: Schema.Literals(["url", "openapi"]),
	name: Schema.String,
	url: Schema.String,
})
export type Server = typeof Server.Type
const Scope = Schema.Struct({
	match: Schema.Literals(["prefix", "exact"]),
	targets: Schema.Array(Schema.String),
})
const Credential = Schema.Struct({
	id: Schema.String,
	vault_id: Schema.String,
	display_name: Schema.NullOr(Schema.String),
	scope: Scope,
})
export type Credential = typeof Credential.Type
export const VaultName = Schema.Struct({ id: Schema.String, name: Schema.String })
export type VaultName = typeof VaultName.Type
export const VaultOptions = Schema.Struct({
	items: Schema.Array(VaultName),
	waiting: Schema.Boolean,
	more: Schema.Boolean,
	error: Schema.optional(Schema.String),
	moreError: Schema.optional(Schema.String),
})
export type VaultOptions = typeof VaultOptions.Type

export const credentialMatches = (credential: Credential, server: Server): boolean =>
	(server.type !== "openapi" || credential.scope.match === "prefix") &&
	matchesBinding(credential.scope, server.url)

export const credentialsFor = (server: Server, credentials: ReadonlyArray<Credential>) =>
	credentials.filter((credential) => credentialMatches(credential, server))

const CheckKey = Schema.Struct({
	vaultIds: Schema.Array(Schema.String),
	explicit: Explicit,
	servers: Schema.Array(Server),
})
export const CredentialChecks = Schema.Struct({
	items: Schema.Array(Credential),
	vaults: Schema.Array(VaultName),
	goneVaults: Schema.Array(Schema.String),
	failedVaults: Schema.Array(Schema.String),
	failedLists: Schema.Array(Schema.String),
	goneServers: Schema.Array(Schema.String),
	failedServers: Schema.Array(Schema.String),
})
export type CredentialChecks = typeof CredentialChecks.Type
export const uncheckedCredentials: CredentialChecks = {
	items: [],
	vaults: [],
	goneVaults: [],
	failedVaults: [],
	failedLists: [],
	goneServers: [],
	failedServers: [],
}

export class CheckWorkspaceCredentials extends Query.Service<CheckWorkspaceCredentials>()(
	"dashboard/WorkspaceCredentialChecks",
	{
		args: CheckKey,
		success: CredentialChecks,
		error: CollectionError,
		staleTime: 0,
	},
) {
	static readonly layer = this.toLayer((args) =>
		Effect.tryPromise({
			try: () => import("./workspace-credential-read.ts"),
			catch: collectionError,
		}).pipe(Effect.flatMap(({ readCredentials }) => readCredentials(args))),
	)
}

export class ReloadWorkspaceCredentials extends Command.Service<ReloadWorkspaceCredentials>()(
	"dashboard/ReloadWorkspaceCredentials",
	{
		args: CheckKey,
		invalidates: (args) => [CheckWorkspaceCredentials.entry(args)],
	},
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export const credentialsProblem = ({
	goneVaults,
	failedVaults,
	failedLists,
	goneServers,
	failedServers,
}: CredentialChecks) => ({
	gone: goneVaults.length > 0 || goneServers.length > 0,
	failed: failedVaults.length > 0 || failedLists.length > 0 || failedServers.length > 0,
})

export const workspaceBindings = (
	servers: ReadonlyArray<Server>,
	vaultIds: ReadonlyArray<string>,
	explicit: typeof Explicit.Type,
	items: ReadonlyArray<Credential>,
) => {
	const bindings = servers.flatMap((server) => {
		const id = explicit[server.name]?.credential_id
		return id !== undefined &&
			credentialsFor(server, items).some((credential) => credential.id === id)
			? [{ mcp_server_name: server.name, credential_id: id }]
			: []
	})
	return {
		...(vaultIds.length === 0 ? {} : { vault_ids: [...vaultIds] }),
		...(bindings.length === 0 ? {} : { mcp_server_credentials: bindings }),
	}
}

export const findServers = (agent: typeof Agent.Type | undefined): ReadonlyArray<Server> =>
	agent === undefined
		? []
		: [
				...agent.mcp_servers,
				...agent.tools.flatMap((tool) =>
					tool.type === "openapi_toolset"
						? [{ type: "openapi" as const, name: tool.name, url: tool.base_url }]
						: [],
				),
			]

export const credentialKey = (
	workspace: Pick<typeof CheckKey.Type, "vaultIds" | "explicit">,
	agent: typeof Agent.Type | undefined,
) => ({ vaultIds: workspace.vaultIds, explicit: workspace.explicit, servers: findServers(agent) })
