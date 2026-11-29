import { Button } from "@checkfu/ui/button"
import { matchesBinding } from "@checkfu/sdk/CredentialTargetUrl"
import { Callout } from "@checkfu/ui/callout"
import { Field } from "@checkfu/ui/field"
import { shortId } from "@checkfu/ui/format"
import { Select } from "@checkfu/ui/input"
import { Description, DescriptionList } from "@checkfu/ui/page-header"
import type { JsonAgent, JsonSession, JsonVault, JsonVaultCredential } from "@checkfu/sdk/client"
import { ERROR_CODES } from "@checkfu/sdk/ErrorCodes"
import type { ErrorCode } from "@checkfu/sdk/ErrorCodes"
import { useQueries, useQueryClient } from "@tanstack/react-query"
import { MAX_SESSION_VAULTS } from "@checkfu/sdk/Limits"
import { Link } from "@tanstack/react-router"
import type * as React from "react"
import type { VaultList } from "../vault-list.ts"
import { credentialQuery, credentialsQuery, lookup, vaultQuery } from "../queries.ts"
import type { Lookup } from "../queries.ts"
import { reconcile } from "../selection.ts"

type Server = JsonAgent["mcp_servers"][number]

export interface ExplicitCredential {
	readonly credential_id: string
	readonly vault_id?: string
}

export type ExplicitCredentials = Readonly<Record<string, ExplicitCredential>>

export const isFor = (credential: JsonVaultCredential, server: Server): boolean =>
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

const choicesFor = (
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

const withParent = <T,>(own: Lookup<T>, parent: Lookup<unknown>): Lookup<T> =>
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
	const goneVaults = [
		...listed.gone,
		...vaultChecks.flatMap((check) =>
			check.state === "gone" && !listed.gone.includes(check.id) ? [check.id] : [],
		),
	]
	const checkedVaults = new Set(
		vaultChecks.flatMap((check) => (check.state === "active" ? [check.id] : [])),
	)
	const listedCredentials = listed.credentials.filter((credential) =>
		checkedVaults.has(credential.vault_id),
	)
	const missing = goneSelections(servers, vaults, vaultIds, explicit, listedCredentials)
	const wanted = servers.flatMap((server) => {
		const chosen = explicit[server.name]
		return chosen !== undefined &&
			chosen.vault_id !== undefined &&
			missing.servers.includes(server.name)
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
	return {
		vaults: [
			...activeOf(vaults).filter((vault) => !goneVaults.includes(vault.id)),
			...vaultChecks.flatMap((check) =>
				check.state === "active" && !vaults.some((vault) => vault.id === check.id)
					? [check.found]
					: [],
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

function ServerError({
	message,
	networkBlocked,
}: {
	readonly message: string
	readonly networkBlocked: boolean
}): React.JSX.Element {
	return (
		<Callout tone="error">
			{message}
			{networkBlocked
				? " Allow its host in the environment's networking, or choose another environment."
				: null}
		</Callout>
	)
}

const credentialLabel = (
	credential: {
		readonly id: string
		readonly vault_id: string
		readonly display_name: string | null
	},
	vaults: ReadonlyArray<JsonVault>,
): string =>
	[
		credential.display_name ?? "Credential",
		vaults.find((vault) => vault.id === credential.vault_id)?.display_name ??
			shortId(credential.vault_id),
		shortId(credential.id),
	].join(" · ")

export function SessionCredentialFields({
	agent,
	vaultList,
	vaultIds,
	onVaults,
	explicit,
	onExplicit,
	error,
	forMachine = false,
}: {
	readonly agent: JsonAgent | undefined
	readonly vaultList: VaultList
	readonly vaultIds: ReadonlyArray<string>
	readonly onVaults: (ids: ReadonlyArray<string>) => void
	readonly explicit: ExplicitCredentials
	readonly onExplicit: (explicit: ExplicitCredentials) => void
	readonly error: ReturnType<typeof placeError>
	readonly forMachine?: boolean
}): React.JSX.Element | null {
	const servers = agent?.mcp_servers ?? []
	const {
		vaults: active,
		credentials,
		gone,
		failed,
	} = useSessionChoices(servers, vaultList.items, vaultIds, explicit)
	const moreVaults = vaultList.more
	if (
		!forMachine &&
		active.length === 0 &&
		servers.length === 0 &&
		gone.vaults.length === 0 &&
		failed.vaults.length === 0 &&
		failed.lists.length === 0
	) {
		return null
	}
	const removeVault = (id: string) => onVaults(vaultIds.filter((chosen) => chosen !== id))
	const full = vaultIds.length >= MAX_SESSION_VAULTS
	return (
		<>
			<fieldset className="space-y-2">
				<legend className="text-control font-medium">Vaults</legend>
				{servers.length === 0 ? null : (
					<p className="text-control text-muted-foreground">
						Each MCP server uses the one credential stored for its URL in these vaults.
					</p>
				)}
				{gone.vaults.map((id) => (
					<div key={id} className="flex items-center gap-2 text-control">
						<span className="text-destructive">
							Vault <span className="font-mono">{shortId(id)}</span> is no longer available.
						</span>
						<Button variant="ghost" size="sm" onClick={() => removeVault(id)}>
							Remove
						</Button>
					</div>
				))}
				{failed.vaults.map(({ id, retry }) => (
					<div key={id} className="flex items-center gap-2 text-control">
						<span className="text-destructive">
							Vault <span className="font-mono">{shortId(id)}</span> could not be checked.
						</span>
						<Button variant="ghost" size="sm" onClick={retry}>
							Retry
						</Button>
						<Button variant="ghost" size="sm" onClick={() => removeVault(id)}>
							Remove
						</Button>
					</div>
				))}
				{failed.lists.map(({ id, retry }) => (
					<div key={`list:${id}`} className="flex items-center gap-2 text-control">
						<span className="text-destructive">
							The credentials in vault <span className="font-mono">{shortId(id)}</span> could not be
							loaded.
						</span>
						<Button variant="ghost" size="sm" onClick={retry}>
							Retry
						</Button>
					</div>
				))}
				{vaultList.error === undefined ? null : (
					<div className="flex items-center gap-2 text-control">
						<span className="text-destructive">
							The vaults could not be loaded: {vaultList.error}
						</span>
						<Button variant="ghost" size="sm" onClick={vaultList.retry}>
							Retry
						</Button>
					</div>
				)}
				{vaultList.loading ? (
					<p className="text-control text-muted-foreground">Loading vaults…</p>
				) : active.length === 0 ? (
					vaultList.error === undefined ? (
						<p className="text-control text-muted-foreground">No active vaults.</p>
					) : null
				) : (
					active.map((vault) => (
						<label key={vault.id} className="flex items-center gap-2 text-control">
							<input
								type="checkbox"
								checked={vaultIds.includes(vault.id)}
								disabled={full && !vaultIds.includes(vault.id)}
								onChange={(event) =>
									onVaults(
										event.target.checked
											? [...vaultIds, vault.id]
											: vaultIds.filter((id) => id !== vault.id),
									)
								}
							/>
							{vault.display_name}
						</label>
					))
				)}
				{full ? (
					<p className="text-control text-muted-foreground">
						A session takes at most {MAX_SESSION_VAULTS} vaults. Remove one to add another.
					</p>
				) : null}
				{moreVaults === null ? null : vaultList.moreError === undefined ? (
					<Button variant="ghost" size="sm" onClick={moreVaults}>
						Load more vaults
					</Button>
				) : (
					<div className="flex items-center gap-2 text-control">
						<span className="text-destructive">
							More vaults could not be loaded: {vaultList.moreError}
						</span>
						<Button variant="ghost" size="sm" onClick={moreVaults}>
							Retry
						</Button>
					</div>
				)}
			</fieldset>
			{servers.map((server) => {
				const choices = choicesFor(server, credentials)
				const chosen = explicit[server.name]?.credential_id
				const unavailable = gone.servers.includes(server.name)
				const unresolved =
					chosen !== undefined &&
					explicit[server.name]?.vault_id === undefined &&
					!choices.some((credential) => credential.id === chosen)
				const unchecked = failed.servers.find((check) => check.server === server.name)
				return (
					<div key={server.name} className="space-y-2">
						<Field
							label={`Credential for ${server.name}`}
							description={<span className="font-mono">{server.url}</span>}
						>
							<Select
								value={chosen ?? ""}
								onChange={(event) => {
									const { [server.name]: _, ...rest } = explicit
									const picked = choices.find((choice) => choice.id === event.target.value)
									onExplicit(
										picked === undefined
											? rest
											: {
													...rest,
													[server.name]: { credential_id: picked.id, vault_id: picked.vault_id },
												},
									)
								}}
							>
								<option value="">Match from the chosen vaults</option>
								{unresolved ? (
									<option value={chosen}>Saved credential {shortId(chosen)}</option>
								) : null}
								{(unavailable || unchecked !== undefined) && chosen !== undefined ? (
									<option value={chosen} disabled>
										{unavailable ? "Unavailable credential" : "Credential"} {shortId(chosen)}
									</option>
								) : null}
								{choices.map((credential) => (
									<option key={credential.id} value={credential.id}>
										{credentialLabel(credential, vaultList.items)}
									</option>
								))}
							</Select>
						</Field>
						{chosen === undefined && suggestedTokens(server, credentials).length > 0 ? (
							<Callout>
								{suggestedTokens(server, credentials).length === 1
									? "An API token in the chosen vaults matches this server."
									: "API tokens in the chosen vaults match this server."}{" "}
								API tokens are never matched from the vaults: choose one above to use it.
							</Callout>
						) : null}
						{unresolved ? (
							<p className="text-control text-muted-foreground">
								Select its vault to view or replace this saved credential, or choose automatic
								matching.
							</p>
						) : null}
						{unavailable ? (
							<Callout tone="error">
								The credential chosen for {server.name} is no longer available. Choose another, or
								match from the chosen vaults.
							</Callout>
						) : null}
						{unchecked === undefined ? null : (
							<Callout tone="error">
								<p>
									The credential chosen for {server.name} could not be checked. Try again, choose
									another, or match from the chosen vaults.
								</p>
								<Button variant="outline" size="sm" className="mt-2" onClick={unchecked.retry}>
									Retry
								</Button>
							</Callout>
						)}
						{error.server === server.name && error.message !== undefined ? (
							<ServerError message={error.message} networkBlocked={error.networkBlocked} />
						) : null}
					</div>
				)
			})}
		</>
	)
}

export const useCredentials = (vaultIds: ReadonlyArray<string>) =>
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

export function SessionBindings({
	session,
}: {
	readonly session: JsonSession
}): React.JSX.Element | null {
	if (session.mcp_server_credentials.length === 0) {
		return null
	}
	return (
		<DescriptionList>
			{session.mcp_server_credentials.map((pair) => (
				<Description key={pair.mcp_server_name} label={`MCP server ${pair.mcp_server_name}`}>
					<span className="font-mono text-xs">
						Credential {shortId(pair.credential_id)}
						{pair.vault_id === undefined ? null : (
							<>
								{" in "}
								<Link
									to="/vaults/$vaultId"
									params={{ vaultId: pair.vault_id }}
									className="hover:underline"
								>
									vault {shortId(pair.vault_id)}
								</Link>
							</>
						)}
					</span>
				</Description>
			))}
		</DescriptionList>
	)
}
