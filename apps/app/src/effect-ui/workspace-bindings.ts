import { matchesBinding } from "@checkfu/sdk/CredentialTargetUrl"
import type { Credential, Server } from "./WorkspaceCredentials.ts"
import type { Explicit } from "./WorkspaceData.ts"

export const credentialMatches = (credential: Credential, server: Server): boolean =>
	(server.type !== "openapi" || credential.scope.match === "prefix") &&
	matchesBinding(credential.scope, server.url)

export const credentialsFor = (server: Server, credentials: ReadonlyArray<Credential>) =>
	credentials.filter((credential) => credentialMatches(credential, server))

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
