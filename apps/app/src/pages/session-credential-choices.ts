import { matchesBinding } from "@checkfu/sdk/CredentialTargetUrl"
import type { JsonAgent, JsonVault, JsonVaultCredential } from "@checkfu/sdk/client"
import { ERROR_CODES } from "@checkfu/sdk/ErrorCodes"
import type { ErrorCode } from "@checkfu/sdk/ErrorCodes"
import { useQueries, useQueryClient } from "@tanstack/react-query"
import { credentialQuery, credentialsQuery, lookup, vaultQuery } from "../queries.ts"
import type { Lookup } from "../queries.ts"
import { reconcile } from "../selection.ts"

type Server =
	| JsonAgent["mcp_servers"][number]
	| { readonly type: "openapi"; readonly name: string; readonly url: string }

export const credentialServers = (agent: JsonAgent | undefined): ReadonlyArray<Server> =>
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

interface ExplicitCredential {
	readonly credential_id: string
	readonly vault_id?: string
}

export type ExplicitCredentials = Readonly<Record<string, ExplicitCredential>>

const isFor = (credential: JsonVaultCredential, server: Server): boolean =>
	(server.type !== "openapi" || credential.auth.scope.match === "prefix") &&
	matchesBinding(credential.auth.scope, server.url)

const usable = (credential: JsonVaultCredential): boolean => credential.custody === "held"

const activeOf = (vaults: ReadonlyArray<JsonVault>): ReadonlyArray<JsonVault> =>
	vaults.filter((vault) => vault.archived_at === null)

export const suggestedTokens = (
	server: Server,
	credentials: ReadonlyArray<JsonVaultCredential>,
): ReadonlyArray<JsonVaultCredential> => {
	const choices = choicesFor(server, credentials)
	return choices.every((credential) => credential.auth.scope.match === "prefix") ? choices : []
}

export const choicesFor = (
	server: Server,
	credentials: ReadonlyArray<JsonVaultCredential>,
): ReadonlyArray<JsonVaultCredential> =>
	credentials.filter((credential) => isFor(credential, server))

export const goneSelections = (
	servers: ReadonlyArray<Server>,
	vaults: ReadonlyArray<JsonVault>,
	vaultIds: ReadonlyArray<string>,
	explicit: ExplicitCredentials,
	credentials: ReadonlyArray<JsonVaultCredential>,
) => ({
	vaults: reconcile(vaultIds, activeOf(vaults)).gone,
	servers: servers.flatMap((server) => {
		const id = explicit[server.name]?.credential_id
		return id !== undefined && reconcile([id], choicesFor(server, credentials)).gone.length > 0
			? [server.name]
			: []
	}),
})

const RANK = { gone: 0, failed: 1, pending: 2, active: 3 } as const

const withParent = <T>(own: Lookup<T>, parent: Lookup<unknown>): Lookup<T> =>
	parent.state !== "active" && RANK[parent.state] < RANK[own.state] ? { state: parent.state } : own

export const useSessionChoices = (
	servers: ReadonlyArray<Server>,
	vaults: ReadonlyArray<JsonVault>,
	vaultIds: ReadonlyArray<string>,
	explicit: ExplicitCredentials,
) => {
	const queryClient = useQueryClient()
	const listed = useCredentials(vaultIds)
	const vaultChecks = useQueries({
		queries: vaultIds.map((id) => ({ ...vaultQuery(id), retry: false })),
		combine: (results) =>
			results.map((result, index) => ({
				id: vaultIds[index] ?? "",
				retry: () => void result.refetch(),
				...lookup(result, (vault) => vault.archived_at === null),
			})),
	})
	const listedGone = new Set(listed.gone)
	const goneVaults = [
		...listed.gone,
		...vaultChecks.flatMap((check) =>
			check.state === "gone" && !listedGone.has(check.id) ? [check.id] : [],
		),
	]
	const checkedVaults = new Set(
		vaultChecks.flatMap((check) => (check.state === "active" ? [check.id] : [])),
	)
	const listedCredentials = listed.credentials.filter((credential) =>
		checkedVaults.has(credential.vault_id),
	)
	const missing = goneSelections(servers, vaults, vaultIds, explicit, listedCredentials)
	const missingServers = new Set(missing.servers)
	const wanted = servers.flatMap((server) => {
		const chosen = explicit[server.name]
		return chosen !== undefined && chosen.vault_id !== undefined && missingServers.has(server.name)
			? [{ server, chosen: { credential_id: chosen.credential_id, vault_id: chosen.vault_id } }]
			: []
	})
	const parentIds = [...new Set(wanted.map(({ chosen }) => chosen.vault_id))]
	const parents = useQueries({
		queries: parentIds.map((id) => ({ ...vaultQuery(id), retry: false })),
		combine: (results) =>
			new Map(
				results.map((result, index) => [
					parentIds[index] ?? "",
					lookup(result, (vault) => vault.archived_at === null),
				]),
			),
	})
	const credentialChecks = useQueries({
		queries: wanted.map(({ chosen }) => ({
			...credentialQuery(chosen.vault_id, chosen.credential_id),
			retry: false,
		})),
		combine: (results) =>
			results.flatMap((result, index) => {
				const want = wanted[index]
				if (want === undefined) {
					return []
				}
				const { server, chosen } = want
				const parent = parents.get(chosen.vault_id) ?? { state: "pending" as const }
				const own = lookup(
					result,
					(credential) =>
						usable(credential) && credential.archived_at === null && isFor(credential, server),
				)
				return [
					{
						server: server.name,
						retry: () => {
							void result.refetch()
							void queryClient.refetchQueries({ queryKey: vaultQuery(chosen.vault_id).queryKey })
						},
						...withParent(own, parent),
					},
				]
			}),
	})
	const goneIds = new Set(goneVaults)
	const listedVaultIds = new Set(vaults.map((vault) => vault.id))
	return {
		vaults: [
			...activeOf(vaults).filter((vault) => !goneIds.has(vault.id)),
			...vaultChecks.flatMap((check) =>
				check.state === "active" && !listedVaultIds.has(check.id) ? [check.found] : [],
			),
		],
		credentials: [
			...listedCredentials,
			...credentialChecks.flatMap((check) => (check.state === "active" ? [check.found] : [])),
		],
		gone: {
			vaults: goneVaults,
			servers: credentialChecks.flatMap((check) => (check.state === "gone" ? [check.server] : [])),
		},
		failed: {
			vaults: vaultChecks.filter((check) => check.state === "failed"),
			servers: credentialChecks.filter((check) => check.state === "failed"),
			lists: listed.failed,
		},
		checking:
			listed.pending ||
			[...vaultChecks, ...credentialChecks].some((check) => check.state === "pending"),
	}
}

type Choices = ReturnType<typeof useSessionChoices>

export const hasGoneSelection = (gone: Choices["gone"]): boolean =>
	gone.vaults.length > 0 || gone.servers.length > 0

export const hasFailedLookup = (failed: Choices["failed"]): boolean =>
	failed.vaults.length > 0 || failed.servers.length > 0 || failed.lists.length > 0

export const bindingsOf = (
	servers: ReadonlyArray<Server>,
	vaultIds: ReadonlyArray<string>,
	explicit: ExplicitCredentials,
	credentials: ReadonlyArray<JsonVaultCredential>,
) => {
	const named = servers.flatMap((server) => {
		const id = explicit[server.name]?.credential_id
		return id !== undefined && reconcile([id], choicesFor(server, credentials)).kept.length > 0
			? [{ mcp_server_name: server.name, credential_id: id }]
			: []
	})
	return {
		...(vaultIds.length === 0 ? {} : { vault_ids: [...vaultIds] }),
		...(named.length === 0 ? {} : { mcp_server_credentials: named }),
	}
}

const SERVER_IN_MESSAGE = /MCP server "([^"]+)"/u

export const placeError = (
	message: string | undefined,
	code: ErrorCode | undefined,
	servers: ReadonlyArray<Server>,
) => {
	const networkBlocked = code === ERROR_CODES.mcpServerBlocked
	const namesServer =
		networkBlocked ||
		code === ERROR_CODES.mcpServerCredentialInvalid ||
		code === ERROR_CODES.mcpServerCredentialsAmbiguous
	const name =
		message !== undefined && namesServer ? SERVER_IN_MESSAGE.exec(message)?.[1] : undefined
	return {
		server: servers.find((server) => server.name === name)?.name,
		message,
		networkBlocked,
	}
}

const useCredentials = (vaultIds: ReadonlyArray<string>) =>
	useQueries({
		queries: vaultIds.map((id) => ({ ...credentialsQuery(id), retry: false })),
		combine: (results) => {
			const lists = results.map((result, index) => ({
				id: vaultIds[index] ?? "",
				retry: () => void result.refetch(),
				...lookup(result),
			}))
			return {
				credentials: lists
					.flatMap((list) => (list.state === "active" ? list.found.data : []))
					.filter((credential) => usable(credential)),
				gone: lists.flatMap((list) => (list.state === "gone" ? [list.id] : [])),
				failed: lists.filter((list) => list.state === "failed"),
				pending: lists.some((list) => list.state === "pending"),
			}
		},
	})
