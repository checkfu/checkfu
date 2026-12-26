import { InboundChannels } from "../Incoming/InboundChannels.ts"
import {
	allowLoopbackMcp,
	mcpAddressAllowed,
	MCP_ADDRESS_REQUIRED,
} from "../Connection/McpDestination.ts"
import { vaultProjectDefinition } from "@checkfu/sdk/ResourceConfiguration"
import { ERROR_CODES } from "@checkfu/sdk/ErrorCodes"
import { BEARER_SEND, tokenProblem } from "@checkfu/sdk/CredentialTarget"
import { environmentVariableBinding } from "@checkfu/sdk/CredentialRepresentation"
import type {
	CreateCatalogCredentialBody,
	CreateCredentialBody,
	OAuthTokens,
	ScopedVaultCredential,
	VaultCredential,
} from "@checkfu/sdk/Api"
import type {
	ApiOAuthCredentialAuth,
	EnvironmentVariableCredentialAuth,
	OAuthCredentialAuth,
	OAuthRefreshSettings,
} from "@checkfu/domain/Vault"
import {
	CredentialId,
	MAX_VAULT_CREDENTIALS,
	VaultId,
	decodeCredentialAuth,
	decodeStoredCredentialAuth,
	encodeCredentialAuth,
	credentialClaimId,
} from "@checkfu/domain/Vault"
import {
	EMPTY_RESOURCE_METADATA,
	StoredResourceMetadata,
	encodeResourceMetadata,
	resourceMetadataFields,
} from "@checkfu/domain/ResourceMetadata"
import { WebhookEvents } from "@checkfu/domain/Webhook"
import type { CredentialAuth, WorkspaceId } from "@checkfu/sdk/Schemas"
import { parsePublicHttpsWebhookUrl } from "@checkfu/sdk/WebhookUrl"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Data from "effect/Data"
import * as DateTime from "effect/DateTime"
import * as Redacted from "effect/Redacted"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import * as Option from "effect/Option"
import * as Struct from "effect/Struct"
import { CheckfuApi } from "./Api.ts"
import { mintConnectToken } from "../Connection/ConnectToken.ts"
import { ConnectionExecutor } from "../Connection/CredentialCustody.ts"
import { OAuthClientRegistry } from "../Connection/OAuthClientRegistry.ts"
import { oauthEndpoint, oauthScopes } from "../Connection/OAuthHttp.ts"
import type { SuppliedOAuthGrant } from "../Connection/SuppliedOAuth.ts"
import { VaultToolCaller, toolInputFits } from "../Connection/VaultToolCall.ts"
import { makeWorkspaceCredentialCheck } from "../Connection/WorkspaceCredentials.ts"
import { VaultCustodySettler } from "../Connection/VaultCustodySettler.ts"
import { appendWorkspaceAudit } from "../Audit/AuditStore.ts"
import { TokenSigning } from "../Session/TokenSigning.ts"
import { sameCredentialTypeAndScope } from "../Tenant/StoredCredentialAuth.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import type {
	CredentialCatalogSource,
	TenantCredentialRecord,
	TenantVaultRecord,
} from "../Tenant/TenantStore.ts"
import { publishVaultEvent } from "../Connection/VaultEvents.ts"
import { listPage } from "./Listing.ts"
import { connectServicesRefusal } from "./ConnectLinks.ts"
import { applyMetadataPatch } from "./ResourceMetadata.ts"
import { CurrentWorkspace } from "./WorkspaceContext.ts"
import {
	reusedKey,
	canonicalJsonDigest,
	handled,
	recordedAt,
	reject,
	sha256Json,
	rejectArchived,
	rejectStaleConfiguration,
	requireEmptyBody,
	rejectWorkspaceErasing,
} from "./HttpHelpers.ts"
import { publicOrigin } from "./PublicOrigin.ts"
import { createIdentity, workspaceCreationScope } from "./ResourceCreation.ts"

export const CatalogCredentialNetwork = Context.Reference<typeof fetch>(
	"@checkfu/api/CatalogCredentialNetwork",
	{ defaultValue: () => (input, init) => fetch(input, init) },
)

const vaultResource = (record: TenantVaultRecord) => ({
	id: VaultId.make(record.id),
	type: "vault" as const,
	display_name: record.display_name,
	custody: record.custody,
	created_at: recordedAt(record.created_at),
	updated_at: recordedAt(record.updated_at),
	archived_at: record.archived_at === null ? null : recordedAt(record.archived_at),
	...resourceMetadataFields(StoredResourceMetadata.make(record.metadata_json)),
})

const authorization = (encoded: string) =>
	Option.match(decodeCredentialAuth(encoded), {
		onNone: () => reject(503, "The credential authorization could not be read."),
		onSome: Effect.succeed,
	})

const oauthKind = (text: string): OAuthCredentialAuth | ApiOAuthCredentialAuth | null => {
	const kind = Option.getOrNull(decodeStoredCredentialAuth(text))
	return kind?.type === "mcp_oauth" || kind?.type === "api_oauth" ? kind : null
}

const variableKind = (text: string): EnvironmentVariableCredentialAuth | null => {
	const kind = Option.getOrNull(decodeStoredCredentialAuth(text))
	return kind?.type === "environment_variable" ? kind : null
}

type ExposedCredential = ScopedVaultCredential & {
	readonly oauth: OAuthCredentialAuth | ApiOAuthCredentialAuth | null
	readonly variable: EnvironmentVariableCredentialAuth | null
}

const exposedRecord = (record: TenantCredentialRecord) =>
	Effect.map(authorization(record.auth_json), (auth): ExposedCredential => ({
		id: CredentialId.make(record.id),
		type: "vault_credential" as const,
		vault_id: VaultId.make(record.vault_id),
		auth,
		display_name: record.display_name,
		custody: record.custody,
		created_at: recordedAt(record.created_at),
		updated_at: recordedAt(record.updated_at),
		archived_at: record.archived_at === null ? null : recordedAt(record.archived_at),
		oauth: oauthKind(record.auth_json),
		variable: variableKind(record.auth_json),
		...resourceMetadataFields(StoredResourceMetadata.make(record.metadata_json)),
	}))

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
	send: CredentialAuth["send"],
	settings: OAuthRefreshSettings | null,
	tokens: {
		readonly access_token: Redacted.Redacted<string>
		readonly expires_at?: DateTime.Utc | null | undefined
		readonly refresh_token?: Redacted.Redacted<string> | undefined
		readonly client_secret?: Redacted.Redacted<string> | null | undefined
	},
) =>
	Effect.gen(function* () {
		const unusable = tokenProblem(send, Redacted.value(tokens.access_token))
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
							...(settings.redirect_uri === undefined
								? {}
								: { redirect_uri: settings.redirect_uri }),
						},
		} satisfies SuppliedOAuthGrant
	})

/** The kind of credential a sign-in gives, beside the kinds of key a service names. */
const SIGN_IN = "sign_in"

const sourceOf = ({
	service,
	credential,
}: Pick<CreateCatalogCredentialBody, "service" | "credential">): CredentialCatalogSource => ({
	service,
	credential,
})

/** Why a connect link changed nothing, in words for the person who holds the link. */
export class ConnectRefused extends Data.TaggedError("ConnectRefused")<{
	readonly message: string
}> {}

const conflict = ({ message }: ConnectRefused) => reject(409, message)

export const CredentialCreator = Effect.gen(function* () {
	const tenants = yield* TenantClient
	const connections = yield* ConnectionExecutor
	const webhookEvents = Option.getOrUndefined(yield* Effect.serviceOption(WebhookEvents))
	const digest = yield* Digest.Digest
	const random = yield* SecureRandom.SecureRandom
	const catalogNetwork = yield* CatalogCredentialNetwork
	const replaceSecret = Effect.fnUntraced(function* (
		workspaceId: WorkspaceId,
		vault_id: VaultId,
		id: CredentialId,
		replacement: ReturnType<typeof connections.put>,
		stored?: { readonly auth_json: string; readonly catalog: CredentialCatalogSource },
	) {
		const put = yield* replacement.pipe(
			Effect.catchTag("ConnectionCallFailed", (error) =>
				Effect.andThen(
					Effect.logError("Credential secret not put", id, error.cause),
					reject(503, "Credential storage is unavailable. Send the token again."),
				),
			),
		)
		if (put.refused !== null) {
			return yield* reject(409, `Credential ${id} no longer holds a secret.`)
		}
		yield* tenants.forTenant(workspaceId).confirmCredentialStored({ vault_id, credential_id: id })
		const rotated = yield* tenants.forTenant(workspaceId).rotateCredential({
			vault_id,
			credential_id: id,
			...stored,
		})
		if (rotated.status === "not_found") {
			return yield* reject(404, `Credential ${id} not found.`, { resource_id: id })
		}
		if (rotated.status === "credential_archived") {
			return yield* rejectArchived("Credential is archived and cannot be modified.", id)
		}
		if (rotated.status === "vault_archived") {
			return yield* rejectArchived("Vault is archived and cannot be modified.", vault_id)
		}
	})
	const channelCredentials = Effect.fnUntraced(function* (
		workspaceId: WorkspaceId,
		vaultId: VaultId,
		stored_auth: string,
	) {
		const channels = yield* InboundChannels
		if (channels === null) {
			return []
		}
		const held = yield* tenants.forTenant(workspaceId).listActiveCredentialsInVault(vaultId)
		const replying = yield* Effect.forEach(
			held.filter(({ auth_json }) => sameCredentialTypeAndScope(auth_json, stored_auth)),
			({ id }) =>
				Effect.map(
					channels.replyingWith(workspaceId, { vault_id: vaultId, credential_id: id }),
					(channel) => (channel === null ? [] : [id]),
				),
		)
		return replying.flat()
	})
	const store = Effect.fnUntraced(function* (
		workspaceId: WorkspaceId,
		vaultId: VaultId,
		payload: CreateCredentialBody,
		options: {
			readonly idempotencyKey?: string | undefined
			readonly refreshRedirectUri?: string | undefined
			readonly catalog?: CredentialCatalogSource
			/** Set for a connect link: whether it also takes over an equal sign-in of unknown service. */
			readonly connect?: { readonly same_auth: boolean }
		},
	) {
		const { idempotencyKey, refreshRedirectUri, catalog, connect: connecting } = options
		const input = payload.auth
		const display_name = payload.display_name ?? null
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
		let stored_auth: string
		let supplied: SuppliedOAuthGrant | null = null
		let kind:
			| OAuthCredentialAuth
			| ApiOAuthCredentialAuth
			| EnvironmentVariableCredentialAuth
			| null = null
		let secret: string
		if (input.type === "mcp_oauth") {
			const settings = yield* refreshSettings(input.refresh)
			supplied = yield* suppliedGrant(input.mcp_server_url, BEARER_SEND, settings, {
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
		} else if (input.type === "api_oauth") {
			const requested = yield* refreshSettings(input.refresh)
			const settings: OAuthRefreshSettings | null =
				requested === null || refreshRedirectUri === undefined
					? requested
					: { ...requested, redirect_uri: refreshRedirectUri }
			const send = input.send ?? BEARER_SEND
			supplied = {
				...(yield* suppliedGrant(input.scope.targets[0] ?? "", send, settings, {
					access_token: input.access_token,
					expires_at: input.expires_at,
					refresh_token: input.refresh?.refresh_token,
					client_secret: input.refresh?.client_secret,
				})),
				...(connecting === undefined ? {} : { connect_link: true as const }),
			}
			auth = { type: "static_secret", scope: input.scope, send }
			kind = { type: "api_oauth", scope: input.scope, send, refresh: settings }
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
		const metadata =
			payload.metadata === undefined
				? EMPTY_RESOURCE_METADATA
				: encodeResourceMetadata(payload.metadata)
		const identity = yield* createIdentity(digest, random, {
			resource: "vault_credential",
			key: idempotencyKey,
			scope: [vaultId],
			body: {
				vault_id: vaultId,
				auth: kind ?? auth,
				display_name,
				...(payload.metadata === undefined ? {} : { metadata }),
				token: yield* sha256Json(digest, ["vault_credential.token", secret]),
			},
		})
		const id = CredentialId.make(identity.id)
		const claimId = yield* credentialClaimId(vaultId, id, auth)
		const created = yield* tenants.forTenant(workspaceId).createCredential({
			id,
			workspace_id: workspaceId,
			vault_id: vaultId,
			auth_json: stored_auth,
			display_name,
			url_claim: claimId,
			metadata_json: metadata,
			max_credentials: MAX_VAULT_CREDENTIALS,
			...(catalog === undefined ? {} : { catalog }),
			...(connecting === undefined
				? {}
				: {
						connect: {
							...connecting,
							channel_credential_ids: yield* channelCredentials(workspaceId, vaultId, stored_auth),
						},
					}),
			...(identity.options === undefined
				? {}
				: {
						idempotency_key_hash: identity.id,
						idempotency_fingerprint: identity.options.commandId,
					}),
		})
		if (created.status === "vault_not_found") {
			return yield* reject(404, `Vault ${vaultId} not found.`, { resource_id: vaultId })
		}
		if (created.status === "vault_archived") {
			return yield* rejectArchived("Vault is archived and cannot be modified.", vaultId)
		}
		if (created.status === "channel_credential") {
			return yield* new ConnectRefused({
				message: `A chat channel replies with this account's credential (${created.credential_ids.join(", ")}), so it was not changed. Update the credential itself, or connect into another vault.`,
			})
		}
		if (created.status === "same_service") {
			const [only, ...others] = created.credential_ids
			if (only === undefined || others.length > 0 || catalog === undefined) {
				return yield* new ConnectRefused({
					message: `The vault holds several credentials for this service: ${created.credential_ids.join(", ")}. None was replaced. Archive all but one, then connect again.`,
				})
			}
			const held = CredentialId.make(only)
			yield* replaceSecret(
				workspaceId,
				vaultId,
				held,
				supplied === null
					? connections.put(vaultId, held, { auth, token: secret }, "replace")
					: connections.putOAuth(vaultId, held, auth, supplied, "replace"),
				{ auth_json: stored_auth, catalog },
			)
			return held
		}
		if (created.status === "limit_reached") {
			return yield* reject(
				409,
				`Vault ${vaultId} already holds ${MAX_VAULT_CREDENTIALS} credentials.`,
			)
		}
		if (created.status === "claim_taken") {
			return auth.scope.match === "exact"
				? yield* reject(
						409,
						"The vault already holds an active credential for this MCP server URL.",
						{ code: ERROR_CODES.credentialUrlTaken },
					)
				: yield* reusedKey
		}
		if (created.status === "idempotency_conflict" || created.status === "already_exists") {
			return yield* reusedKey
		}
		if (created.status === "created") {
			yield* publishVaultEvent(
				{ webhookEvents, random },
				{
					event_type: "vault_credential.created",
					resource_type: "vault_credential",
					resource_id: id,
					vault_id: vaultId,
					workspace_id: workspaceId,
				},
			)
		}
		if (created.credential.custody === "storing") {
			const put =
				supplied === null
					? connections.put(vaultId, id, { auth, token: secret }, "create")
					: connections.putOAuth(vaultId, id, auth, supplied, "create")
			yield* put.pipe(
				Effect.catchTag("ConnectionCallFailed", (error) =>
					Effect.andThen(
						Effect.logError("Credential secret not put", id, error.cause),
						reject(
							503,
							`Credential ${id} was created, but its token was not stored. Send the token again: ${
								identity.options === undefined
									? "update the credential with it"
									: "retry this request with the same Idempotency-Key"
							}.`,
						),
					),
				),
			)
			yield* tenants
				.forTenant(workspaceId)
				.confirmCredentialStored({ vault_id: vaultId, credential_id: id })
		}
		return id
	})
	const create = (
		workspaceId: WorkspaceId,
		vaultId: VaultId,
		payload: CreateCredentialBody,
		idempotencyKey?: string,
	) =>
		store(workspaceId, vaultId, payload, { idempotencyKey }).pipe(
			Effect.catchTag("ConnectRefused", conflict),
		)
	const checkedBody = Effect.fnUntraced(function* ({
		token,
		display_name,
		metadata,
		...request
	}: CreateCatalogCredentialBody) {
		const checked = yield* Effect.promise(async () => {
			const { checkedCatalogCredential } = await import("../Connection/Catalog.ts")
			return checkedCatalogCredential({ ...request, token: Redacted.value(token) }, catalogNetwork)
		})
		if (!checked.ok) {
			return yield* reject(
				400,
				checked.message,
				checked.refused === true ? { code: ERROR_CODES.credentialRefused } : undefined,
			)
		}
		return {
			auth: { ...checked.auth, token },
			display_name: display_name ?? checked.display_name,
			...(metadata === undefined ? {} : { metadata }),
		} satisfies CreateCredentialBody
	})
	const createFromCatalog = (
		workspaceId: WorkspaceId,
		vaultId: VaultId,
		payload: CreateCatalogCredentialBody,
		idempotencyKey?: string,
	) =>
		Effect.flatMap(checkedBody(payload), (body) =>
			store(workspaceId, vaultId, body, { idempotencyKey, catalog: sourceOf(payload) }),
		).pipe(Effect.catchTag("ConnectRefused", conflict))
	// Replaces the secret of the vault's one credential for this service and kind, or creates one.
	const connect = (
		workspaceId: WorkspaceId,
		vaultId: VaultId,
		payload: CreateCredentialBody,
		options: {
			readonly service: string
			readonly sharesTarget: boolean
			readonly refreshRedirectUri?: string | undefined
		},
	) =>
		store(workspaceId, vaultId, payload, {
			refreshRedirectUri: options.refreshRedirectUri,
			catalog: { service: options.service, credential: SIGN_IN },
			connect: { same_auth: !options.sharesTarget },
		})
	const connectFromCatalog = (
		workspaceId: WorkspaceId,
		vaultId: VaultId,
		payload: CreateCatalogCredentialBody,
	) =>
		Effect.flatMap(checkedBody(payload), (body) =>
			store(workspaceId, vaultId, body, {
				catalog: sourceOf(payload),
				connect: { same_auth: false },
			}),
		)
	return { create, createFromCatalog, connect, connectFromCatalog, replaceSecret }
})

/** Refuses ending a credential, or a vault, that an inbound channel still replies with. */
const refuseWhileChannelReplies = (
	workspaceId: WorkspaceId,
	reference: { readonly vault_id: string; readonly credential_id?: string },
) =>
	Effect.gen(function* () {
		const channels = yield* InboundChannels
		const channel = channels === null ? null : yield* channels.replyingWith(workspaceId, reference)
		if (channel !== null) {
			return yield* reject(
				409,
				`Inbound channel ${channel} replies with ${reference.credential_id === undefined ? `a credential of vault ${reference.vault_id}` : `credential ${reference.credential_id}`}: give the channel another credential or revoke it first.`,
				{ resource_id: channel },
			)
		}
	})

export const VaultsLive = HttpApiBuilder.group(CheckfuApi, "vaults", (handlers) =>
	Effect.gen(function* () {
		const tenants = yield* TenantClient
		const connections = yield* ConnectionExecutor
		const settler = Option.getOrUndefined(yield* Effect.serviceOption(VaultCustodySettler))
		const webhookEvents = Option.getOrUndefined(yield* Effect.serviceOption(WebhookEvents))
		const digest = yield* Digest.Digest
		const random = yield* SecureRandom.SecureRandom
		const credentials = yield* CredentialCreator
		const connectKeys = (yield* TokenSigning)("connect")
		const clients = yield* OAuthClientRegistry

		const publishEvent = (input: Parameters<typeof publishVaultEvent>[1]) =>
			publishVaultEvent({ webhookEvents, random }, input)

		const renderCredential = ({ auth, oauth, variable, ...credential }: ExposedCredential) =>
			Effect.gen(function* () {
				if (variable !== null) {
					return { ...credential, auth: variable } satisfies VaultCredential
				}
				if (oauth === null) {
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
				const stored =
					oauth.refresh === undefined || oauth.refresh === null
						? oauth.refresh
						: {
								token_endpoint: oauth.refresh.token_endpoint,
								client_id: oauth.refresh.client_id,
								token_endpoint_auth: oauth.refresh.token_endpoint_auth,
								scope: oauth.refresh.scope,
								resource: oauth.refresh.resource,
							}
				const refresh =
					stored !== undefined
						? stored
						: held === null
							? null
							: {
									token_endpoint: held.token_endpoint,
									client_id: held.client_id,
									token_endpoint_auth: held.client_auth,
									scope: held.scope === "" ? null : held.scope,
									resource: held.resource,
								}
				const expires_at =
					summary === null || summary.expires_at === null ? null : recordedAt(summary.expires_at)
				return oauth.type === "api_oauth"
					? ({
							...credential,
							auth: {
								type: "api_oauth" as const,
								scope: oauth.scope,
								send: oauth.send,
								expires_at,
								refresh,
							},
						} satisfies VaultCredential)
					: ({
							...credential,
							auth: {
								type: "mcp_oauth" as const,
								mcp_server_url: oauth.mcp_server_url,
								expires_at,
								refresh,
							},
						} satisfies VaultCredential)
			})

		const createdCredential = Effect.fnUntraced(function* (
			workspaceId: WorkspaceId,
			id: CredentialId,
		) {
			const latest = yield* tenants.forTenant(workspaceId).getCredential(id)
			if (latest === null || latest.status === "deleted") {
				return yield* reject(404, `Credential ${id} was deleted after creation committed.`)
			}
			return yield* renderCredential(yield* exposedRecord(latest))
		})

		const hasCredential = yield* makeWorkspaceCredentialCheck
		const requireVault = (id: VaultId) =>
			Effect.gen(function* () {
				const workspaceId = yield* CurrentWorkspace
				const committed = yield* tenants.forTenant(workspaceId).getVault(id)
				if (
					committed === null ||
					committed.status === "deleted" ||
					committed.workspace_id !== workspaceId
				) {
					return yield* reject(404, `Vault ${id} not found.`, { resource_id: id })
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
			const vault = yield* requireVault(id)
			const metadata = StoredResourceMetadata.make(vault.metadata_json)
			if (sha256 !== undefined) {
				const config = vaultProjectDefinition({
					display_name: vault.display_name,
					...resourceMetadataFields(metadata),
				})
				const hash = yield* canonicalJsonDigest(digest, config)
				if (hash !== sha256) {
					return yield* rejectStaleConfiguration("Vault", id, "sent")
				}
			}
			return { configuration_version: vault.configuration_version, metadata }
		})

		const requireCredential = (vaultId: VaultId, id: CredentialId) =>
			Effect.gen(function* () {
				const workspaceId = yield* CurrentWorkspace
				yield* requireVault(vaultId)
				const committed = yield* tenants.forTenant(workspaceId).getCredential(id)
				if (
					committed === null ||
					committed.auth_json === "" ||
					committed.status === "deleted" ||
					committed.vault_id !== vaultId
				) {
					return yield* reject(404, `Credential ${id} not found.`, { resource_id: id })
				}
				return committed
			})

		const settleErase = (workspaceId: WorkspaceId, vaultId: VaultId, id: CredentialId) =>
			Effect.gen(function* () {
				const tenant = tenants.forTenant(workspaceId)
				const current = yield* tenant.getCredential(id)
				if (current === null || current.custody === "erased") {
					return true
				}
				if (settler !== undefined) {
					return yield* settler.settleErase(tenant, vaultId, id)
				}
				const erased = yield* connections.erase(vaultId, id).pipe(
					Effect.as(true),
					Effect.catchTag("ConnectionCallFailed", (error) =>
						Effect.as(Effect.logError("Credential secret not erased", id, error.cause), false),
					),
					Effect.catchDefect((defect) =>
						Effect.as(Effect.logWarning("Credential secret erasure failed", id, defect), false),
					),
				)
				if (erased) {
					yield* Effect.logInfo("Credential secret erased", id)
					yield* tenant.confirmCredentialErased({ vault_id: vaultId, credential_id: id })
				}
				return erased
			})

		const settleSeal = (workspaceId: WorkspaceId, id: VaultId) =>
			Effect.gen(function* () {
				const tenant = tenants.forTenant(workspaceId)
				const current = yield* tenant.getVault(id)
				if (current === null || current.sealed) {
					return true
				}
				if (settler !== undefined) {
					return yield* settler.settleSeal(tenant, id)
				}
				const sealed = yield* connections.seal(id).pipe(
					Effect.as(true),
					Effect.catchTag("ConnectionCallFailed", (error) =>
						Effect.as(Effect.logError("Vault secrets not erased", id, error.cause), false),
					),
					Effect.catchDefect((defect) =>
						Effect.as(Effect.logWarning("Vault seal failed", id, defect), false),
					),
				)
				if (sealed) {
					yield* Effect.logInfo("Vault secrets erased", id)
					yield* tenant.confirmVaultSealed(id)
				}
				return sealed
			})

		return handlers
			.handle("create", ({ payload, headers }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const { display_name, metadata } = vaultProjectDefinition(payload).body
					const identity = yield* createIdentity(digest, random, {
						resource: "vault",
						key: headers["idempotency-key"],
						scope: workspaceCreationScope(workspaceId),
						body: {
							display_name,
							...(metadata === undefined ? {} : { metadata }),
						},
					})
					const id = VaultId.make(identity.id)
					const created = yield* tenants.forTenant(workspaceId).createVault({
						id,
						workspace_id: workspaceId,
						display_name,
						metadata_json:
							metadata === undefined ? EMPTY_RESOURCE_METADATA : encodeResourceMetadata(metadata),
						...(identity.options === undefined
							? {}
							: {
									idempotency_key_hash: identity.id,
									idempotency_fingerprint: identity.options.commandId,
								}),
					})
					if (created.status === "erasing") {
						return yield* rejectWorkspaceErasing(workspaceId)
					}
					if (created.status === "idempotency_conflict" || created.status === "already_exists") {
						return yield* reusedKey
					}
					yield* tenants.directory.registerVaultDirectory(created.vault.id, workspaceId)
					if (created.status === "created") {
						yield* publishEvent({
							event_type: "vault.created",
							resource_type: "vault",
							resource_id: created.vault.id,
							workspace_id: workspaceId,
						})
					}
					return vaultResource(created.vault)
				}).pipe(handled),
			)
			.handle("list", ({ query }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const page = yield* tenants.forTenant(workspaceId).listVaults({
						workspace_id: workspaceId,
						...(query.include_archived === undefined
							? {}
							: { include_archived: query.include_archived }),
						...(query.order === undefined ? {} : { order: query.order }),
						...(query.limit === undefined ? {} : { limit: query.limit }),
						...(query.page === undefined ? {} : { page: query.page }),
					})
					return listPage(page.data.map(vaultResource), page.next_page)
				}).pipe(handled),
			)
			.handle("get", ({ params }) =>
				Effect.gen(function* () {
					const vault = yield* requireVault(params.vault_id)
					return vaultResource(vault)
				}).pipe(handled),
			)
			.handle("update", ({ params, payload }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const id = params.vault_id
					const before = yield* requireVault(id)
					const expected = yield* expectedConfiguration(
						id,
						payload.precondition?.configuration_sha256,
						payload.metadata !== undefined,
					)
					const metadata =
						payload.metadata === undefined || expected === undefined
							? undefined
							: yield* applyMetadataPatch(expected.metadata, payload.metadata)
					const updated = yield* tenants.forTenant(workspaceId).updateVault({
						id,
						workspace_id: workspaceId,
						...(expected === undefined
							? {}
							: { expected_configuration_version: expected.configuration_version }),
						...(payload.display_name === undefined || payload.display_name === null
							? {}
							: { display_name: payload.display_name }),
						...(metadata === undefined || metadata === expected?.metadata
							? {}
							: { metadata_json: metadata }),
					})
					if (updated.status === "not_found") {
						return yield* reject(404, `Vault ${id} not found.`, { resource_id: id })
					}
					if (updated.status === "archived") {
						return yield* rejectArchived("Vault is archived and cannot be modified.", id)
					}
					if (updated.status === "configuration_conflict") {
						return yield* rejectStaleConfiguration("Vault", id, "raced")
					}
					const renamed = before.display_name !== updated.vault.display_name
					const metadataChanged = before.metadata_json !== updated.vault.metadata_json
					if (renamed || metadataChanged) {
						yield* appendWorkspaceAudit({
							workspace_id: workspaceId,
							action: "vault.updated",
							resource_id: id,
							detail: {
								...(renamed
									? {
											display_name: {
												from: before.display_name,
												to: updated.vault.display_name,
											},
										}
									: {}),
								metadata_changed: metadataChanged,
							},
						})
					}
					return vaultResource(updated.vault)
				}).pipe(handled),
			)
			.handle("delete", ({ params }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const id = params.vault_id
					yield* refuseWhileChannelReplies(workspaceId, { vault_id: id })
					const result = yield* tenants
						.forTenant(workspaceId)
						.deleteVault({ id, workspace_id: workspaceId })
					if (result.status === "not_found") {
						return yield* reject(404, `Vault ${id} not found.`, { resource_id: id })
					}
					if (result.status === "ended") {
						yield* publishEvent({
							event_type: "vault.deleted",
							resource_type: "vault",
							resource_id: id,
							workspace_id: workspaceId,
						})
						for (const credId of result.retired_credential_ids) {
							yield* publishEvent({
								event_type: "vault_credential.deleted",
								resource_type: "vault_credential",
								resource_id: credId,
								vault_id: id,
								workspace_id: workspaceId,
							})
						}
					}
					yield* settleSeal(workspaceId, id)
					return { id, type: "vault_deleted" as const }
				}).pipe(handled),
			)
			.handle("archive", ({ params, query, request }) =>
				Effect.gen(function* () {
					yield* requireEmptyBody(
						request,
						"Vault archive takes no body. Pass configuration_sha256 in the query string.",
					)
					const workspaceId = yield* CurrentWorkspace
					const id = params.vault_id
					yield* requireVault(id)
					yield* refuseWhileChannelReplies(workspaceId, { vault_id: id })
					const expected = yield* expectedConfiguration(id, query.configuration_sha256)
					const result = yield* tenants.forTenant(workspaceId).archiveVault({
						id,
						workspace_id: workspaceId,
						...(expected === undefined
							? {}
							: { expected_configuration_version: expected.configuration_version }),
					})
					if (result.status === "not_found") {
						return yield* reject(404, `Vault ${id} not found.`, { resource_id: id })
					}
					if (result.status === "configuration_conflict") {
						return yield* rejectStaleConfiguration("Vault", id, "raced")
					}
					if (result.status === "ended") {
						yield* publishEvent({
							event_type: "vault.archived",
							resource_type: "vault",
							resource_id: id,
							workspace_id: workspaceId,
						})
						for (const credId of result.retired_credential_ids) {
							yield* publishEvent({
								event_type: "vault_credential.archived",
								resource_type: "vault_credential",
								resource_id: credId,
								vault_id: id,
								workspace_id: workspaceId,
							})
						}
					}
					yield* settleSeal(workspaceId, id)
					const latestVault = yield* requireVault(id)
					return vaultResource(latestVault)
				}).pipe(handled),
			)
			.handle("createCredential", ({ params, payload, headers }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					yield* requireVault(params.vault_id)
					return yield* createdCredential(
						workspaceId,
						yield* credentials.create(
							workspaceId,
							params.vault_id,
							payload,
							headers["idempotency-key"],
						),
					)
				}).pipe(handled),
			)
			.handle("createCatalogCredential", ({ params, payload, headers }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					yield* requireVault(params.vault_id)
					return yield* createdCredential(
						workspaceId,
						yield* credentials.createFromCatalog(
							workspaceId,
							params.vault_id,
							payload,
							headers["idempotency-key"],
						),
					)
				}).pipe(handled),
			)
			.handle("createConnectSession", ({ params, payload }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const vault = yield* requireVault(params.vault_id)
					if (vault.status === "archived") {
						return yield* rejectArchived(
							"Vault is archived and cannot be modified.",
							params.vault_id,
						)
					}
					const returnUrl =
						payload.return_url === undefined ? null : parsePublicHttpsWebhookUrl(payload.return_url)
					if (payload.return_url !== undefined && returnUrl === null) {
						return yield* reject(400, "return_url must be an HTTPS URL on a public host.")
					}
					const services = payload.services === undefined ? null : [...new Set(payload.services)]
					const refused =
						services === null ? null : yield* connectServicesRefusal(clients, workspaceId, services)
					if (refused !== null) {
						return yield* reject(400, refused)
					}
					const origin = yield* publicOrigin
					if (origin === undefined) {
						return yield* reject(400, "Invalid request URL.")
					}
					const exp =
						Math.floor((yield* Clock.currentTimeMillis) / 1000) +
						(payload.expires_in_seconds ?? 900)
					const keys = yield* connectKeys
					const token = yield* Effect.promise(() =>
						mintConnectToken(
							{
								workspace_id: workspaceId,
								vault_id: params.vault_id,
								services,
								return_url: returnUrl,
								exp,
							},
							keys,
						),
					)
					return {
						type: "vault_connect_session" as const,
						url: `${origin}/connect/${token}`,
						expires_at: DateTime.makeUnsafe(exp * 1000),
					}
				}).pipe(handled),
			)
			.handle("callTool", ({ params, payload }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					yield* requireVault(params.vault_id)
					const url = payload.mcp_server_url
					if (!mcpAddressAllowed(url, yield* allowLoopbackMcp)) {
						return yield* reject(400, MCP_ADDRESS_REQUIRED)
					}
					const args = payload.arguments ?? {}
					if (!toolInputFits(args)) {
						return yield* reject(400, "The tool arguments exceed 64 KiB.")
					}
					const credential = {
						vault_id: params.vault_id,
						credential_id: payload.credential_id,
					}
					if (!(yield* hasCredential(workspaceId, credential))) {
						return yield* reject(404, `Credential ${payload.credential_id} not found.`, {
							resource_id: payload.credential_id,
						})
					}
					const callTool = yield* VaultToolCaller
					if (callTool === null) {
						return yield* reject(503, "Tool calls are currently unavailable.")
					}
					const callId = `vault-tool/${yield* random.uuidV4()}`
					const answer = yield* callTool({
						...credential,
						url,
						callId,
						name: payload.name,
						arguments: args,
						allowWrites: payload.allow_writes === true,
					})
					switch (answer.type) {
						case "unlisted":
							return yield* reject(400, answer.message)
						case "missing":
							return yield* reject(404, `The server has no tool ${payload.name}.`)
						case "writes":
							return yield* reject(
								400,
								`The server does not mark ${payload.name} read-only. Set allow_writes to call it.`,
							)
						case "ready": {
							const record = {
								workspace_id: workspaceId,
								resource_id: params.vault_id,
								detail: {
									call_id: callId,
									credential_id: payload.credential_id,
									server: new URL(url).host,
									tool: payload.name,
									writes: payload.allow_writes === true,
								},
							}
							yield* appendWorkspaceAudit({ ...record, action: "vault.tool_called" })
							const outcome = yield* answer.call
							// The tool has run, so a failure here must not read as one of the call.
							yield* appendWorkspaceAudit({
								...record,
								action: "vault.tool_finished",
								detail: {
									...record.detail,
									failed: outcome?.ok !== true || outcome.isError,
								},
							}).pipe(
								Effect.catchCause((cause) =>
									Effect.logError("A tool call's outcome was not recorded", cause),
								),
							)
							return outcome?.ok === true
								? {
										type: "vault_tool_call" as const,
										content: outcome.content.map((block) =>
											block.type === "text"
												? block
												: { type: "image" as const, data: block.data, mime_type: block.mimeType },
										),
										...(outcome.structuredContent === undefined
											? {}
											: { structured_content: outcome.structuredContent }),
										is_error: outcome.isError,
									}
								: {
										type: "vault_tool_call" as const,
										content: [
											{
												type: "text" as const,
												text:
													outcome !== undefined && "message" in outcome
														? outcome.message
														: "The server did not finish the call. Check the tool before calling it again.",
											},
										],
										is_error: true,
									}
						}
					}
				}).pipe(handled),
			)
			.handle("listCredentials", ({ params, query }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					yield* requireVault(params.vault_id)
					const page = yield* tenants.forTenant(workspaceId).listCredentials({
						workspace_id: workspaceId,
						vault_id: params.vault_id,
						...(query.include_archived === undefined
							? {}
							: { include_archived: query.include_archived }),
						...(query.order === undefined ? {} : { order: query.order }),
						...(query.limit === undefined ? {} : { limit: query.limit }),
						...(query.page === undefined ? {} : { page: query.page }),
					})
					const rendered = yield* Effect.forEach(
						page.data,
						(record) => Effect.flatMap(exposedRecord(record), renderCredential),
						{ concurrency: 8 },
					)
					return listPage(rendered, page.next_page)
				}).pipe(handled),
			)
			.handle("getCredential", ({ params }) =>
				Effect.gen(function* () {
					const cred = yield* requireCredential(params.vault_id, params.credential_id)
					return yield* renderCredential(yield* exposedRecord(cred))
				}).pipe(handled),
			)
			.handle("updateCredential", ({ params, payload }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const vault_id = params.vault_id
					const id = params.credential_id
					const vault = yield* requireVault(vault_id)
					const committed = yield* requireCredential(vault_id, id)
					const auth = payload.auth
					const oauth = auth === undefined ? undefined : Struct.omit(auth, ["type"])
					const token = payload.token
					const metadata =
						payload.metadata === undefined
							? undefined
							: yield* applyMetadataPatch(
									StoredResourceMetadata.make(committed.metadata_json),
									payload.metadata,
								)
					if (token !== undefined || oauth !== undefined) {
						if (vault.status !== "active") {
							return yield* rejectArchived("Vault is archived and cannot be modified.", vault_id)
						}
						if (committed.custody !== "held" && committed.custody !== "storing") {
							return yield* rejectArchived("Credential is archived and cannot be modified.", id)
						}
						const storedAuth = yield* authorization(committed.auth_json)
						const kind = oauthKind(committed.auth_json)
						if (kind === null ? oauth !== undefined : auth?.type !== kind.type) {
							return yield* reject(
								400,
								kind === null
									? "Only an mcp_oauth or api_oauth credential takes OAuth tokens."
									: `Replace the tokens of an ${kind.type} credential with auth.type ${kind.type} and auth.access_token.`,
							)
						}
						let replacement
						if (token !== undefined) {
							const unusable = tokenProblem(storedAuth.send, Redacted.value(token))
							if (unusable !== undefined) {
								return yield* reject(400, unusable)
							}
							replacement = connections.put(
								vault_id,
								id,
								{ auth: storedAuth, token: Redacted.value(token) },
								"replace",
							)
						} else if (oauth !== undefined && kind !== null) {
							if (kind.refresh === undefined) {
								return yield* reject(
									400,
									"This credential was authorized in the dashboard. Reconnect it there.",
								)
							}
							const grant = yield* suppliedGrant(
								kind.type === "mcp_oauth" ? kind.mcp_server_url : (kind.scope.targets[0] ?? ""),
								kind.type === "mcp_oauth" ? BEARER_SEND : kind.send,
								kind.refresh,
								oauth,
							)
							replacement = connections.putOAuth(vault_id, id, storedAuth, grant, "replace")
						} else {
							return yield* reject(400, "Send a replacement token.")
						}
						yield* credentials.replaceSecret(workspaceId, vault_id, id, replacement)
					}
					const updated = yield* tenants.forTenant(workspaceId).updateCredential({
						vault_id,
						credential_id: id,
						...(payload.display_name === undefined ? {} : { display_name: payload.display_name }),
						...(metadata === undefined ? {} : { metadata_json: metadata }),
					})
					if (updated.status === "not_found") {
						return yield* reject(404, `Credential ${id} not found.`, { resource_id: id })
					}
					if (updated.status === "credential_archived") {
						return yield* rejectArchived("Credential is archived and cannot be modified.", id)
					}
					if (updated.status === "vault_archived") {
						return yield* rejectArchived("Vault is archived and cannot be modified.", vault_id)
					}
					yield* appendWorkspaceAudit({
						workspace_id: workspaceId,
						action: "vault_credential.updated",
						resource_id: id,
						detail: { vault_id, secret_replaced: token !== undefined || oauth !== undefined },
					})
					return yield* renderCredential(yield* exposedRecord(updated.credential))
				}).pipe(handled),
			)
			.handle("deleteCredential", ({ params }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const vault = yield* tenants.forTenant(workspaceId).getVault(params.vault_id)
					if (vault === null || vault.workspace_id !== workspaceId) {
						return yield* reject(404, `Vault ${params.vault_id} not found.`, {
							resource_id: params.vault_id,
						})
					}
					const id = params.credential_id
					yield* refuseWhileChannelReplies(workspaceId, {
						vault_id: params.vault_id,
						credential_id: id,
					})
					const result = yield* tenants
						.forTenant(workspaceId)
						.deleteCredential({ vault_id: params.vault_id, credential_id: id })
					if (result.status === "not_found") {
						return yield* reject(404, `Credential ${id} not found.`, { resource_id: id })
					}
					if (result.status === "updated") {
						yield* publishEvent({
							event_type: "vault_credential.deleted",
							resource_type: "vault_credential",
							resource_id: id,
							vault_id: params.vault_id,
							workspace_id: workspaceId,
						})
					}
					yield* settleErase(workspaceId, params.vault_id, id)
					return { id, type: "vault_credential_deleted" as const }
				}).pipe(handled),
			)
			.handle("archiveCredential", ({ params }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					yield* requireVault(params.vault_id)
					const id = params.credential_id
					yield* refuseWhileChannelReplies(workspaceId, {
						vault_id: params.vault_id,
						credential_id: id,
					})
					const result = yield* tenants
						.forTenant(workspaceId)
						.archiveCredential({ vault_id: params.vault_id, credential_id: id })
					if (result.status === "not_found") {
						return yield* reject(404, `Credential ${id} not found.`, { resource_id: id })
					}
					if (result.status === "updated") {
						yield* publishEvent({
							event_type: "vault_credential.archived",
							resource_type: "vault_credential",
							resource_id: id,
							vault_id: params.vault_id,
							workspace_id: workspaceId,
						})
					}
					yield* settleErase(workspaceId, params.vault_id, id)
					const latestCred = yield* requireCredential(params.vault_id, id)
					return yield* renderCredential(yield* exposedRecord(latestCred))
				}).pipe(handled),
			)
	}),
)
