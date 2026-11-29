import {
	choicesFor,
	credentialServers,
	suggestedTokens,
	useSessionChoices,
} from "./session-credential-choices.ts"
import type { ExplicitCredentials, placeError } from "./session-credential-choices.ts"
import { Button } from "@checkfu/ui/button"
import { Callout } from "@checkfu/ui/callout"
import { Field } from "@checkfu/ui/field"
import { shortId } from "@checkfu/ui/format"
import { Select } from "@checkfu/ui/input"
import { Description, DescriptionList } from "@checkfu/ui/page-header"
import type { JsonAgent, JsonSession, JsonVault } from "@checkfu/sdk/client"
import { MAX_SESSION_VAULTS } from "@checkfu/sdk/Limits"
import { Link } from "@tanstack/react-router"
import type * as React from "react"
import type { VaultList } from "../vault-list.ts"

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
	const servers = credentialServers(agent)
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
				{servers.some((server) => server.type !== "openapi") ? (
					<p className="text-control text-muted-foreground">
						Each MCP server uses the one credential stored for its URL in these vaults.
					</p>
				) : null}
				{servers.some((server) => server.type === "openapi") ? (
					<p className="text-control text-muted-foreground">
						Choose a credential for each OpenAPI toolset that needs one.
					</p>
				) : null}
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
				const explicitOnly = server.type === "openapi"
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
								<option value="">
									{explicitOnly ? "No credential" : "Match from the chosen vaults"}
								</option>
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
						{!explicitOnly &&
						chosen === undefined &&
						suggestedTokens(server, credentials).length > 0 ? (
							<Callout>
								{suggestedTokens(server, credentials).length === 1
									? "An API token in the chosen vaults matches this server."
									: "API tokens in the chosen vaults match this server."}{" "}
								API tokens are never matched from the vaults: choose one above to use it.
							</Callout>
						) : null}
						{unresolved ? (
							<p className="text-control text-muted-foreground">
								Select its vault to view or replace this saved credential, or{" "}
								{explicitOnly ? "clear the choice." : "choose automatic matching."}
							</p>
						) : null}
						{unavailable ? (
							<Callout tone="error">
								The credential chosen for {server.name} is no longer available. Choose another, or{" "}
								{explicitOnly ? "clear the choice." : "match from the chosen vaults."}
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
