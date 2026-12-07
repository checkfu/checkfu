import {
	allowLoopbackMcp,
	mcpAddressAllowed,
	MCP_ADDRESS_REQUIRED,
} from "../Connection/McpDestination.ts"
import { vaultProjectDefinition } from "@checkfu/sdk/ResourceConfiguration"
import { ERROR_CODES } from "@checkfu/sdk/ErrorCodes"
import { BEARER_SEND, tokenProblem } from "@checkfu/sdk/CredentialTarget"
import {
	bearerCredentialTarget,
	environmentVariableBinding,
} from "@checkfu/sdk/CredentialRepresentation"
import type { OAuthTokens, ScopedVaultCredential, VaultCredential } from "@checkfu/sdk/Api"
import type {
	EnvironmentVariableCredentialAuth,
	OAuthCredentialAuth,
	OAuthRefreshSettings,
} from "@checkfu/domain/Vault/VaultTypes"
import type { CredentialAuth } from "@checkfu/sdk/Schemas"
import { ArchiveCredential } from "@checkfu/domain/Vault/ArchiveCredential.command"
import { ArchiveCredentialDecision } from "@checkfu/domain/Vault/ArchiveCredential.decision"
import { ArchiveVault } from "@checkfu/domain/Vault/ArchiveVault.command"
import { ConfirmCredentialStored } from "@checkfu/domain/Vault/ConfirmCredentialStored.command"
import { ConfirmCredentialStoredDecision } from "@checkfu/domain/Vault/ConfirmCredentialStored.decision"
import { CreateCredential } from "@checkfu/domain/Vault/CreateCredential.command"
import { CreateCredentialDecision } from "@checkfu/domain/Vault/CreateCredential.decision"
import { CreateVault } from "@checkfu/domain/Vault/CreateVault.command"
import { Credential } from "@checkfu/domain/Vault/Credential.aggregate"
import { CredentialId } from "@checkfu/domain/Vault/Credential.id"
import {
	CredentialUrlClaimId,
	credentialClaimId,
} from "@checkfu/domain/Vault/CredentialUrlClaim.aggregate"
import { CredentialArchivedError } from "@checkfu/domain/Vault/CredentialArchived.rejection"
import { CredentialSecrets } from "@checkfu/domain/Vault/CredentialSecrets.external"
import { CredentialView } from "@checkfu/domain/Vault/CredentialView.view"
import type { CredentialViewSnapshot } from "@checkfu/domain/Vault/CredentialView.view"
import {
	CredentialAuthText,
	decodeCredentialAuth,
	decodeStoredCredentialAuth,
	encodeCredentialAuth,
} from "@checkfu/domain/Vault/VaultTypes"
import { DeleteCredential } from "@checkfu/domain/Vault/DeleteCredential.command"
import { DeleteCredentialDecision } from "@checkfu/domain/Vault/DeleteCredential.decision"
import { DeleteVault } from "@checkfu/domain/Vault/DeleteVault.command"
import { makeSealVaultSecrets } from "@checkfu/domain/Vault/SealVaultSecrets"
import { makeRevokeCredentialSecret } from "@checkfu/domain/Vault/RevokeCredentialSecret"
import { RotateCredential } from "@checkfu/domain/Vault/RotateCredential.command"
import { RotateCredentialDecision } from "@checkfu/domain/Vault/RotateCredential.decision"
import { UpdateCredential } from "@checkfu/domain/Vault/UpdateCredential.command"
import { UpdateCredentialDecision } from "@checkfu/domain/Vault/UpdateCredential.decision"
import { UpdateVault, VaultConfigurationConflict } from "@checkfu/domain/Vault/UpdateVault.command"
import { Vault } from "@checkfu/domain/Vault/Vault.aggregate"
import { VaultId } from "@checkfu/domain/Vault/Vault.id"
import { VaultArchivedError } from "@checkfu/domain/Vault/VaultArchived.rejection"
import { VaultView } from "@checkfu/domain/Vault/VaultView.view"
import type { VaultSnapshot } from "@checkfu/domain/Vault/VaultView.view"
import { encodeResourceMetadata, resourceMetadataFields } from "@checkfu/domain/ResourceMetadata"
import * as Context from "effect/Context"
import * as DateTime from "effect/DateTime"
import * as Redacted from "effect/Redacted"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import type * as Duration from "effect/Duration"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Effect from "effect/Effect"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import * as Option from "effect/Option"
import * as Struct from "effect/Struct"
import { CheckfuApi } from "./Api.ts"
import { ConnectionExecutor } from "../Connection/CredentialCustody.ts"
import { oauthEndpoint, oauthScopes } from "../Connection/OAuthHttp.ts"
import type { SuppliedOAuthGrant } from "../Connection/SuppliedOAuth.ts"
import { makeVaultListers } from "./Listing.ts"
import { applyMetadataPatch } from "./ResourceMetadata.ts"
import { CurrentWorkspace } from "./WorkspaceContext.ts"
import {
	reusedKey,
	bestEffortAfterCommit,
	canonicalJsonDigest,
	commitForStream,
	handled,
	orCommitted,
	recordedAt,
	retryAfterCommit,
	present,
	reject,
	sha256Json,
} from "./HttpHelpers.ts"
import { createIdentity, workspaceCreationScope } from "./ResourceCreation.ts"

export const VaultReadWaitTimeout = Context.Reference<Duration.Input>(
	"@checkfu/api/VaultReadWaitTimeout",
	{ defaultValue: () => "5 seconds" },
)

const latest = <C>(...receipts: ReadonlyArray<ReadonlyArray<C>>): ReadonlyArray<C> =>
	receipts.findLast((commits) => commits.length > 0) ?? []

const vaultResource = ({ metadata, ...snapshot }: VaultSnapshot) => ({
	...snapshot,
	...resourceMetadataFields(metadata),
})

const authorization = (encoded: string) =>
	Option.match(decodeCredentialAuth(encoded), {
		onNone: () => reject(503, "The credential authorization could not be read."),
		onSome: Effect.succeed,
	})

const oauthKind = (text: string): OAuthCredentialAuth | null => {
	const kind = Option.getOrNull(decodeStoredCredentialAuth(text))
	return kind?.type === "mcp_oauth" ? kind : null
}

const variableKind = (text: string): EnvironmentVariableCredentialAuth | null => {
	const kind = Option.getOrNull(decodeStoredCredentialAuth(text))
	return kind?.type === "environment_variable" ? kind : null
}

const exposed = ({ metadata, ...snapshot }: CredentialViewSnapshot) =>
	Effect.map(authorization(snapshot.auth), (auth) => ({
		...snapshot,
		auth,
		oauth: oauthKind(snapshot.auth),
		variable: variableKind(snapshot.auth),
		...resourceMetadataFields(metadata),
	}))

type ExposedCredential = ScopedVaultCredential & {
	readonly oauth: OAuthCredentialAuth | null
	readonly variable: EnvironmentVariableCredentialAuth | null
}

const publicHttps = (value: string, field: string) => {
	try {
		return Effect.succeed(oauthEndpoint(value).href)
	} catch {
		return reject(400, `${field} must be an HTTPS URL on a public host.`)
	}
}

const requestedScopes = (value: string) => {
	try {
		return Effect.succeed(oauthScopes(value).join(" "))
	} catch {
		return reject(400, "refresh.scope must be space-separated OAuth scopes.")
	}
}

const refreshSettings = (refresh: OAuthTokens["refresh"]) =>
	Effect.gen(function* () {
		if (refresh === undefined || refresh === null) {
			return null
		}
		const scope = yield* requestedScopes(refresh.scope ?? "")
		return {
			token_endpoint: yield* publicHttps(refresh.token_endpoint, "refresh.token_endpoint"),
			client_id: refresh.client_id,
			token_endpoint_auth: refresh.token_endpoint_auth,
			scope: scope === "" ? null : scope,
			resource:
				refresh.resource === undefined || refresh.resource === null
					? null
					: yield* publicHttps(refresh.resource, "refresh.resource"),
		} satisfies OAuthRefreshSettings
	})

const suppliedGrant = (
	server_url: string,
	settings: OAuthRefreshSettings | null,
	tokens: {
		readonly access_token: Redacted.Redacted<string>
		readonly expires_at?: DateTime.Utc | null | undefined
		readonly refresh_token?: Redacted.Redacted<string> | undefined
		readonly client_secret?: Redacted.Redacted<string> | null | undefined
	},
) =>
	Effect.gen(function* () {
		const unusable = tokenProblem(BEARER_SEND, Redacted.value(tokens.access_token))
		if (unusable !== undefined) {
			return yield* reject(400, unusable)
		}
		const refreshToken = tokens.refresh_token ?? null
		const clientSecret =
			tokens.client_secret === undefined || tokens.client_secret === null
				? null
				: Redacted.value(tokens.client_secret)
		if (settings === null && (refreshToken !== null || clientSecret !== null)) {
			return yield* reject(
				400,
				"This credential has no refresh settings. Send only access_token and expires_at.",
			)
		}
		if (settings !== null && refreshToken === null) {
			return yield* reject(400, "This credential refreshes its token: send a refresh token.")
		}
		if (
			settings !== null &&
			(settings.token_endpoint_auth === "none") !== (clientSecret === null)
		) {
			return yield* reject(
				400,
				settings.token_endpoint_auth === "none"
					? "Leave out the client secret when token_endpoint_auth is none."
					: `token_endpoint_auth ${settings.token_endpoint_auth} needs a client secret.`,
			)
		}
		return {
			server_url,
			access_token: Redacted.value(tokens.access_token),
			expires_at:
				tokens.expires_at === undefined || tokens.expires_at === null
					? null
					: DateTime.toEpochMillis(tokens.expires_at),
			refresh:
				settings === null || refreshToken === null
					? null
					: {
							refresh_token: Redacted.value(refreshToken),
							token_endpoint: settings.token_endpoint,
							client_id: settings.client_id,
							client_secret: clientSecret,
							client_auth: settings.token_endpoint_auth,
							scope: settings.scope ?? "",
							resource: settings.resource,
						},
		} satisfies SuppliedOAuthGrant
	})

export const VaultsLive = HttpApiBuilder.group(CheckfuApi, "vaults", (handlers) =>
	Effect.gen(function* () {
		const vaults = yield* Vault
		const vaultViews = yield* VaultView
		const credentials = yield* Credential
		const credentialViews = yield* CredentialView
		const createCredential = yield* CreateCredentialDecision
		const archiveCredential = yield* ArchiveCredentialDecision
		const deleteCredential = yield* DeleteCredentialDecision
		const rotateCredential = yield* RotateCredentialDecision
		const updateCredential = yield* UpdateCredentialDecision
		const confirmStored = yield* ConfirmCredentialStoredDecision
		const secrets = yield* CredentialSecrets
		const inRuntime = Effect.provideService(RuntimeContext, yield* RuntimeContext)
		const revokeSecret = yield* makeRevokeCredentialSecret
		const sealSecrets = yield* makeSealVaultSecrets
		const digest = yield* Digest.Digest
		const random = yield* SecureRandom.SecureRandom
		const list = yield* makeVaultListers
		const connections = yield* ConnectionExecutor

		const renderCredential = ({ auth, oauth, variable, ...credential }: ExposedCredential) =>
			Effect.gen(function* () {
				if (variable !== null) {
					return { ...credential, auth: variable } satisfies VaultCredential
				}
				const target = bearerCredentialTarget(auth)
				if (target === undefined || oauth === null) {
					return { ...credential, auth } satisfies VaultCredential
				}
				const summary =
					credential.custody === "held" || credential.custody === "storing"
						? yield* connections
								.oauthSummary(credential.vault_id, credential.id)
								.pipe(
									Effect.catchTag("ConnectionCallFailed", () =>
										reject(503, "Credential storage is unavailable. Try again."),
									),
								)
						: null
				const held = summary?.refresh ?? null
				const refresh =
					oauth.refresh !== undefined
						? oauth.refresh
						: held === null
							? null
							: {
									token_endpoint: held.token_endpoint,
									client_id: held.client_id,
									token_endpoint_auth: held.client_auth,
									scope: held.scope === "" ? null : held.scope,
									resource: held.resource,
								}
				return {
					...credential,
					auth: {
						type: "mcp_oauth" as const,
						mcp_server_url: target,
						expires_at:
							summary === null || summary.expires_at === null
								? null
								: recordedAt(summary.expires_at),
						refresh,
					},
				}
			})

		const requireVault = (id: VaultId) =>
			Effect.gen(function* () {
				const workspaceId = yield* CurrentWorkspace
				const committed = yield* vaults.get(id)
				if (
					committed.status === "" ||
					committed.status === "deleted" ||
					committed.workspace_id !== workspaceId
				) {
					return yield* reject(404, `Vault ${id} not found.`)
				}
				return committed
			})

		const expectedConfiguration = Effect.fnUntraced(function* (
			id: VaultId,
			sha256: string | undefined,
			patchesMetadata = false,
		) {
			if (sha256 === undefined && !patchesMetadata) {
				return undefined
			}
			const { display_name, metadata, configuration_version } = yield* requireVault(id)
			if (sha256 !== undefined) {
				const config = vaultProjectDefinition({ display_name, ...resourceMetadataFields(metadata) })
				const hash = yield* canonicalJsonDigest(digest, config)
				if (hash !== sha256) {
					return yield* new VaultConfigurationConflict({ vault_id: id })
				}
			}
			return { configuration_version, metadata }
		})

		const requireCredential = (vaultId: VaultId, id: CredentialId) =>
			Effect.gen(function* () {
				yield* requireVault(vaultId)
				const committed = yield* credentials.get(id)
				const { auth } = committed
				if (
					auth === "" ||
					committed.status === "" ||
					committed.status === "deleted" ||
					committed.vault_id !== vaultId
				) {
					return yield* reject(404, `Credential ${id} not found.`)
				}
				return { ...committed, auth }
			})

		const claimOf = (vaultId: VaultId, id: CredentialId) =>
			Effect.gen(function* () {
				const committed = yield* credentials.get(id)
				return committed.status === "" || committed.vault_id !== vaultId
					? yield* reject(404, `Credential ${id} not found.`)
					: CredentialUrlClaimId.make(committed.url_claim)
			})

		const readVault = (id: VaultId) =>
			Effect.gen(function* () {
				const ref = Vault.ref(id)
				const found = Option.getOrNull(yield* vaultViews.get(ref))
				if (found !== null) {
					return found
				}
				const timeout = yield* VaultReadWaitTimeout
				const projected = yield* vaultViews.waitFor(ref, { type: "vault" }, { timeout })
				return projected ?? (yield* reject(503, `Vault ${id} projection is not ready.`))
			}).pipe(Effect.map(vaultResource))

		const readCredential = (id: CredentialId) =>
			Effect.gen(function* () {
				const ref = Credential.ref(id)
				const found = Option.getOrNull(yield* credentialViews.get(ref))
				if (found !== null) {
					return yield* exposed(found)
				}
				const timeout = yield* VaultReadWaitTimeout
				const projected = yield* credentialViews.waitFor(
					ref,
					{ type: "vault_credential" },
					{ timeout },
				)
				return projected === null
					? yield* reject(503, `Credential ${id} projection is not ready.`)
					: yield* exposed(projected)
			})

		const committedVault = (id: VaultId) =>
			Effect.gen(function* () {
				const state = yield* requireVault(id)
				if (state.created_at === 0) {
					return yield* retryAfterCommit(`Vault ${id} is not readable yet.`)
				}
				return {
					id,
					type: "vault" as const,
					display_name: state.display_name,
					metadata: state.metadata,
					custody: { storing: state.storing, held: state.held, erasing: state.erasing },
					created_at: recordedAt(state.created_at),
					updated_at: recordedAt(state.updated_at),
					archived_at: state.archived_at === null ? null : recordedAt(state.archived_at),
				} satisfies VaultSnapshot
			})

		const committedCredential = (vaultId: VaultId, id: CredentialId, displayName?: string | null) =>
			Effect.gen(function* () {
				const state = yield* requireCredential(vaultId, id)
				const notReadable = retryAfterCommit(`Credential ${id} is not readable yet.`)
				if (state.created_at === 0 || state.custody === "") {
					return yield* notReadable
				}
				const named =
					displayName === undefined
						? Option.getOrNull(yield* credentialViews.get(Credential.ref(id)))
						: { display_name: displayName }
				if (named === null) {
					return yield* notReadable
				}
				return {
					id,
					type: "vault_credential" as const,
					vault_id: vaultId,
					auth: CredentialAuthText.make(state.auth),
					display_name: named.display_name,
					custody: state.custody,
					metadata: state.metadata,
					created_at: recordedAt(state.created_at),
					updated_at: recordedAt(state.updated_at),
					archived_at: state.archived_at === null ? null : recordedAt(state.archived_at),
				} satisfies CredentialViewSnapshot
			})

		const vaultAfter = (
			id: VaultId,
			receipt: { readonly stream: string; readonly version: number },
		) =>
			vaultViews
				.get(Vault.ref(id), { atLeast: receipt })
				.pipe(orCommitted(Effect.asSome(committedVault(id))))

		const credentialAfter = (
			vaultId: VaultId,
			id: CredentialId,
			commits: ReadonlyArray<{ readonly stream: string; readonly version: number }>,
			displayName?: string | null,
		) => {
			const commit = commitForStream(commits, `Credential/${id}`)
			return credentialViews
				.get(Credential.ref(id), commit === undefined ? {} : { atLeast: commit })
				.pipe(orCommitted(Effect.asSome(committedCredential(vaultId, id, displayName))))
		}

		const revoked = (vaultId: VaultId, id: CredentialId) =>
			Effect.flatMap(credentials.get(id), ({ custody }) =>
				custody === "erased"
					? Effect.succeed(true)
					: revokeSecret(vaultId, id).pipe(
							inRuntime,
							Effect.as(true),
							Effect.catchTag("CredentialSecretsUnavailable", () => Effect.succeed(false)),
							Effect.catchDefect((defect) =>
								Effect.as(
									Effect.logWarning("Credential secret erasure left to its policy", id, defect),
									false,
								),
							),
						),
			)

		const sealed = (id: VaultId) =>
			Effect.flatMap(vaults.get(id), (state) =>
				state.sealed
					? Effect.succeed(true)
					: sealSecrets(id).pipe(
							inRuntime,
							Effect.as(true),
							Effect.catchTag("CredentialSecretsUnavailable", () => Effect.succeed(false)),
							Effect.catchDefect((defect) =>
								Effect.as(Effect.logWarning("Vault seal left to its policy", id, defect), false),
							),
						),
			)

		const erasedCredential = (vaultId: VaultId, id: CredentialId, confirmed: boolean) =>
			Effect.gen(function* () {
				const projected = confirmed
					? yield* credentialViews
							.waitFor(
								Credential.ref(id),
								{ custody: "erased" },
								{ timeout: yield* VaultReadWaitTimeout },
							)
							.pipe(Effect.catchTag("WaitTimeout", () => Effect.succeed(null)))
					: null
				if (projected !== null) {
					return yield* exposed(projected)
				}
				const committed = yield* credentials.get(id)
				const parent = yield* vaults.get(vaultId)
				return [
					committed.status === "",
					committed.status === "deleted",
					committed.vault_id !== vaultId,
					parent.status === "",
					parent.status === "deleted",
				].some(Boolean)
					? yield* reject(404, `Credential ${id} not found.`)
					: yield* exposed(yield* committedCredential(vaultId, id))
			})

		const stored = (vault_id: VaultId, credential_id: CredentialId) =>
			confirmStored
				.send(new ConfirmCredentialStored({ vault_id, credential_id }))
				.pipe(
					Effect.catchDefect(() =>
						reject(
							503,
							`Credential ${credential_id} holds its token, but that was not recorded. Send the token again.`,
						),
					),
				)

		return handlers
			.handle("create", ({ payload, headers }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const { display_name, metadata } = vaultProjectDefinition(payload).body
					const identity = yield* createIdentity(digest, random, {
						resource: "vault",

						key: headers["idempotency-key"],
						scope: workspaceCreationScope(workspaceId),
						body: { display_name, ...(metadata === undefined ? {} : { metadata }) },
					})
					const id = VaultId.make(identity.id)
					const receipt = yield* vaults
						.send(
							new CreateVault({
								vault_id: id,
								workspace_id: workspaceId,
								display_name,
								...(metadata === undefined ? {} : { metadata: encodeResourceMetadata(metadata) }),
							}),
							identity.options,
						)
						.pipe(Effect.catchTag("VaultAlreadyExists", () => reusedKey))
					const result = yield* vaultAfter(id, receipt)
					return vaultResource(
						yield* present(result, 404, `Vault ${id} was deleted after creation committed.`),
					)
				}).pipe(handled),
			)
			.handle("list", ({ query }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					return yield* list.vaults("vault", { ...query, workspace_id: workspaceId }, (id) =>
						Effect.gen(function* () {
							const vaultId = VaultId.make(id)
							yield* requireVault(vaultId)
							return yield* readVault(vaultId)
						}),
					)
				}).pipe(handled),
			)
			.handle("get", ({ params }) =>
				Effect.gen(function* () {
					yield* requireVault(params.vault_id)
					return yield* readVault(params.vault_id)
				}).pipe(handled),
			)
			.handle("update", ({ params, payload }) =>
				Effect.gen(function* () {
					const id = params.vault_id
					yield* requireVault(id)
					const expected = yield* expectedConfiguration(
						id,
						payload.precondition?.configuration_sha256,
						payload.metadata !== undefined,
					)
					const metadata =
						payload.metadata === undefined || expected === undefined
							? undefined
							: yield* applyMetadataPatch(expected.metadata, payload.metadata)
					const receipt = yield* vaults.send(
						new UpdateVault({
							vault_id: id,
							...(expected === undefined
								? {}
								: { expected_configuration_version: expected.configuration_version }),
							changes: {
								...(payload.display_name === undefined || payload.display_name === null
									? {}
									: { display_name: payload.display_name }),
								...(metadata === undefined || metadata === expected?.metadata ? {} : { metadata }),
							},
						}),
					)
					const result = yield* vaultAfter(id, receipt)
					return vaultResource(yield* present(result, 404, `Vault ${id} not found.`))
				}).pipe(handled),
			)
			.handle("delete", ({ params }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const id = params.vault_id
					const current = yield* vaults.get(id)
					if (current.status === "" || current.workspace_id !== workspaceId) {
						return yield* reject(404, `Vault ${id} not found.`)
					}
					yield* vaults.send(new DeleteVault({ vault_id: id }))
					yield* sealed(id)
					return { id, type: "vault_deleted" as const }
				}).pipe(handled),
			)
			.handle("archive", ({ params, query }) =>
				Effect.gen(function* () {
					const id = params.vault_id
					yield* requireVault(id)
					const expected = yield* expectedConfiguration(id, query.configuration_sha256)
					const receipt = yield* vaults.send(
						new ArchiveVault({
							vault_id: id,
							...(expected === undefined
								? {}
								: { expected_configuration_version: expected.configuration_version }),
						}),
					)
					yield* sealed(id)
					if (receipt.events.length === 0) {
						yield* requireVault(id)
						const projected = Option.getOrNull(yield* vaultViews.get(Vault.ref(id)))
						return vaultResource(projected?.archived_at ? projected : yield* committedVault(id))
					}
					const result = yield* vaultAfter(id, receipt)
					return vaultResource(yield* present(result, 404, `Vault ${id} not found.`))
				}).pipe(handled),
			)
			.handle("createCredential", ({ params, payload, headers }) =>
				Effect.gen(function* () {
					yield* requireVault(params.vault_id)
					const input = payload.auth
					const mcpAddress =
						input.type === "mcp_oauth"
							? input.mcp_server_url
							: input.type === "static_secret" && input.scope.match === "exact"
								? input.scope.targets[0]
								: undefined
					if (mcpAddress !== undefined && !mcpAddressAllowed(mcpAddress, yield* allowLoopbackMcp)) {
						return yield* reject(400, MCP_ADDRESS_REQUIRED)
					}
					let auth: CredentialAuth
					let stored_auth: typeof CredentialAuthText.Type
					let supplied: SuppliedOAuthGrant | null = null
					let kind: OAuthCredentialAuth | EnvironmentVariableCredentialAuth | null = null
					let secret: string
					if (input.type === "mcp_oauth") {
						const settings = yield* refreshSettings(input.refresh)
						supplied = yield* suppliedGrant(input.mcp_server_url, settings, {
							access_token: input.access_token,
							expires_at: input.expires_at,
							refresh_token: input.refresh?.refresh_token,
							client_secret: input.refresh?.client_secret,
						})
						auth = {
							type: "static_secret",
							scope: { match: "exact", targets: [input.mcp_server_url] },
							send: BEARER_SEND,
						}
						kind = { type: "mcp_oauth", mcp_server_url: input.mcp_server_url, refresh: settings }
						stored_auth = encodeCredentialAuth(kind)
						secret = JSON.stringify(supplied)
					} else if (input.type === "environment_variable") {
						const { token, ...variable } = input
						kind = { ...variable, send: variable.send ?? BEARER_SEND }
						auth = environmentVariableBinding(kind)
						const refused = tokenProblem(auth.send, Redacted.value(token))
						if (refused !== undefined) {
							return yield* reject(400, refused)
						}
						stored_auth = encodeCredentialAuth(kind)
						secret = Redacted.value(token)
					} else {
						const { token, ...scoped } = input
						const refused = tokenProblem(scoped.send, Redacted.value(token))
						if (refused !== undefined) {
							return yield* reject(400, refused)
						}
						auth = scoped
						stored_auth = encodeCredentialAuth(scoped)
						secret = Redacted.value(token)
					}
					const display_name = payload.display_name ?? null
					const metadata =
						payload.metadata === undefined ? undefined : encodeResourceMetadata(payload.metadata)
					const identity = yield* createIdentity(digest, random, {
						resource: "vault_credential",

						key: headers["idempotency-key"],
						scope: [params.vault_id],
						body: {
							vault_id: params.vault_id,
							auth: kind ?? auth,
							display_name,
							...(metadata === undefined ? {} : { metadata }),
							token: yield* sha256Json(digest, ["vault_credential.token", secret]),
						},
					})
					const id = CredentialId.make(identity.id)
					const receipt = yield* createCredential
						.send(
							new CreateCredential({
								vault_id: params.vault_id,
								credential_id: id,
								auth: stored_auth,
								display_name,
								url_claim: yield* credentialClaimId(params.vault_id, id, auth),
								...(metadata === undefined ? {} : { metadata }),
							}),
							identity.options,
						)
						.pipe(
							Effect.catchTags({
								CredentialAlreadyExists: () => reusedKey,
								CredentialClaimTaken: () =>
									auth.scope.match === "exact"
										? reject(
												409,
												"The vault already holds an active credential for this MCP server URL.",
												{
													code: ERROR_CODES.credentialUrlTaken,
												},
											)
										: reusedKey,
							}),
						)
					const put =
						supplied === null
							? secrets.put({
									vault_id: params.vault_id,
									credential_id: id,
									secret: Redacted.make(secret),
									auth,
									mode: "create",
								})
							: connections
									.putOAuth(params.vault_id, id, auth, supplied, "create")
									.pipe(
										Effect.catchTag("ConnectionCallFailed", () =>
											Effect.fail({ _tag: "CredentialSecretsUnavailable" as const }),
										),
									)
					yield* put.pipe(
						inRuntime,
						Effect.catchTag("CredentialSecretsUnavailable", () =>
							reject(
								503,
								`Credential ${id} was created, but its token was not stored. Send the token again: ${
									identity.options === undefined
										? "update the credential with it"
										: "retry this request with the same Idempotency-Key"
								}.`,
							),
						),
					)
					const confirmed = yield* stored(params.vault_id, id)
					const result = yield* credentialAfter(
						params.vault_id,
						id,
						latest(receipt.commits, confirmed.commits),
						display_name,
					)
					const snapshot = yield* present(
						result,
						404,
						`Credential ${id} was deleted after creation committed.`,
					)
					return yield* renderCredential(yield* exposed(snapshot))
				}).pipe(handled),
			)
			.handle("listCredentials", ({ params, query }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					yield* requireVault(params.vault_id)
					const page = yield* list.credentials(
						"vault_credential",
						{ ...query, agent_id: params.vault_id, workspace_id: workspaceId },
						(id) =>
							Effect.gen(function* () {
								const credentialId = CredentialId.make(id)
								yield* requireCredential(params.vault_id, credentialId)
								return yield* readCredential(credentialId)
							}),
					)
					return {
						...page,
						data: yield* Effect.forEach(page.data, renderCredential, { concurrency: 8 }),
					}
				}).pipe(handled),
			)
			.handle("getCredential", ({ params }) =>
				Effect.gen(function* () {
					yield* requireCredential(params.vault_id, params.credential_id)
					return yield* renderCredential(yield* readCredential(params.credential_id))
				}).pipe(handled),
			)
			.handle("updateCredential", ({ params, payload }) =>
				Effect.gen(function* () {
					const vault_id = params.vault_id
					const id = params.credential_id
					yield* requireVault(vault_id)
					const auth = payload.auth
					const oauth = auth?.type === "mcp_oauth" ? Struct.omit(auth, ["type"]) : undefined
					const token = payload.token
					const metadata =
						payload.metadata === undefined
							? undefined
							: yield* applyMetadataPatch(
									(yield* requireCredential(vault_id, id)).metadata,
									payload.metadata,
								)
					let earlier: ReadonlyArray<{ readonly stream: string; readonly version: number }> = []
					if (token !== undefined || oauth !== undefined) {
						const committed = yield* requireCredential(vault_id, id)
						if (committed.custody !== "held" && committed.custody !== "storing") {
							return yield* new CredentialArchivedError({ credential_id: id })
						}
						const storedAuth = yield* authorization(committed.auth)
						if ((yield* vaults.get(vault_id)).status !== "active") {
							return yield* new VaultArchivedError({ vault_id })
						}
						const kind = oauthKind(committed.auth)
						const isOAuth = kind !== null
						if (isOAuth !== (oauth !== undefined)) {
							return yield* reject(
								400,
								isOAuth
									? "Replace the tokens of an mcp_oauth credential with auth.access_token."
									: "Only an mcp_oauth credential takes OAuth tokens.",
							)
						}
						let replacement
						if (token !== undefined) {
							const unusable = tokenProblem(storedAuth.send, Redacted.value(token))
							if (unusable !== undefined) {
								return yield* reject(400, unusable)
							}
							replacement = secrets.put({
								vault_id,
								credential_id: id,
								secret: token,
								auth: storedAuth,
								mode: "replace",
							})
						} else if (oauth !== undefined && kind !== null) {
							if (kind.refresh === undefined) {
								return yield* reject(
									400,
									"This credential was authorized in the dashboard. Reconnect it there.",
								)
							}
							const grant = yield* suppliedGrant(kind.mcp_server_url, kind.refresh, oauth)
							replacement = connections
								.putOAuth(vault_id, id, storedAuth, grant, "replace")
								.pipe(
									Effect.catchTag("ConnectionCallFailed", () =>
										Effect.fail({ _tag: "CredentialSecretsUnavailable" as const }),
									),
								)
						} else {
							return yield* reject(400, "Send a replacement token.")
						}
						const put = yield* replacement.pipe(
							inRuntime,
							Effect.catchTag("CredentialSecretsUnavailable", () =>
								reject(503, "Credential storage is unavailable. Send the token again."),
							),
						)
						if (put.refused !== null) {
							return yield* reject(409, `Credential ${id} no longer holds a secret.`)
						}
						const confirmed = yield* stored(vault_id, id)
						const rotated = yield* rotateCredential
							.send(new RotateCredential({ vault_id, credential_id: id }))
							.pipe(
								Effect.catchDefect(() =>
									reject(
										503,
										`Credential ${id} holds the new token, but the rotation was not recorded. Send the token again.`,
									),
								),
							)
						earlier = latest(confirmed.commits, rotated.commits)
					}
					const receipt = yield* updateCredential.send(
						new UpdateCredential({
							vault_id,
							credential_id: id,
							changes: {
								...(payload.display_name === undefined
									? {}
									: { display_name: payload.display_name }),
								...(metadata === undefined ? {} : { metadata }),
							},
						}),
					)
					const result = yield* credentialAfter(
						vault_id,
						id,
						latest(earlier, receipt.commits),
						payload.display_name,
					)
					const snapshot = yield* present(result, 404, `Credential ${id} not found.`)
					return yield* renderCredential(yield* exposed(snapshot))
				}).pipe(handled),
			)
			.handle("deleteCredential", ({ params }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const vault = yield* vaults.get(params.vault_id)
					if (vault.status === "" || vault.workspace_id !== workspaceId) {
						return yield* reject(404, `Vault ${params.vault_id} not found.`)
					}
					const id = params.credential_id
					const receipt = yield* deleteCredential.send(
						new DeleteCredential({
							vault_id: params.vault_id,
							credential_id: id,
							url_claim: yield* claimOf(params.vault_id, id),
						}),
					)
					yield* revoked(params.vault_id, id)
					yield* credentialAfter(params.vault_id, id, receipt.commits).pipe(
						Effect.asVoid,
						bestEffortAfterCommit,
					)
					return { id, type: "vault_credential_deleted" as const }
				}).pipe(handled),
			)
			.handle("archiveCredential", ({ params }) =>
				Effect.gen(function* () {
					yield* requireVault(params.vault_id)
					const id = params.credential_id
					yield* archiveCredential.send(
						new ArchiveCredential({
							vault_id: params.vault_id,
							credential_id: id,
							url_claim: yield* claimOf(params.vault_id, id),
						}),
					)
					const confirmed = yield* revoked(params.vault_id, id)
					const result = yield* erasedCredential(params.vault_id, id, confirmed)
					return yield* renderCredential(result)
				}).pipe(handled),
			)
	}),
)
