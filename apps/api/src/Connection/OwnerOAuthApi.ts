import * as Cloudflare from "@alchemy.run/cloudflare"
import { toolEffect } from "@checkfu/integrations/connectors"
import { truncateText, WorkspaceId } from "@checkfu/sdk/Schemas"
import {
	CredentialId,
	MAX_VAULT_CREDENTIALS,
	VaultId,
	decodeCredentialAuth,
	decodeStoredCredentialAuth,
	encodeCredentialAuth,
	credentialClaimId,
} from "@checkfu/domain/Vault"
import { EMPTY_RESOURCE_METADATA } from "@checkfu/domain/ResourceMetadata"
import { BEARER_SEND, credentialBinding } from "@checkfu/sdk/CredentialTarget"
import * as Cause from "effect/Cause"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { createIdentity } from "../Http/ResourceCreation.ts"
import { SessionHostWorker } from "../Harness/SessionHost.ts"
import type { SessionHostShape } from "../Harness/SessionHost.ts"
import { MAX_TOOL_LIST_BYTES, MCP_LIST_TIMEOUT_MS, McpListOutcome } from "@checkfu/pi/mcp"
import type { McpToolDescriptor } from "@checkfu/pi/mcp"
import { MAX_TOOL_RESULT_TEXT_LENGTH } from "@checkfu/pi/session-protocol"
import { TenantClient } from "../Tenant/TenantClient.ts"
import { isCatalogMcpServer } from "./CatalogMcpServers.ts"
import { credentialAccessInVault } from "./CredentialCustody.ts"
import type { McpPreview, McpPreviewRequest } from "./McpPreview.ts"
import type { ApiSignIn } from "./ApiOAuthSignIn.ts"
import type { StoredOAuthClient } from "./OAuthClientRegistry.ts"
import { oauthEndpoint } from "./OAuthHttp.ts"
import type { OAuthStartRequest, OAuthStartResult, OwnerOAuthStatus } from "./OAuthCalls.ts"

/** A workspace holds one OAuth client per catalog service. */
const MAX_WORKSPACE_CLIENTS = 1000

const unavailable: OwnerOAuthStatus = {
	state: "unavailable",
	expires_at: null,
	issuer: null,
	server_url: null,
}
const refused = (
	reason: Extract<OAuthStartResult, { readonly type: "refused" }>["reason"],
	credential_id: string | null,
): OAuthStartResult => ({ type: "refused", reason, credential_id })
const safe = <A, E, R>(call: Effect.Effect<A, E, R>, fallback: () => A) =>
	call.pipe(
		Effect.catchCause((cause) =>
			Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.sync(fallback),
		),
	)
type SignIn = Pick<ApiSignIn, "name" | "auth"> & { readonly api: ApiSignIn["api"] | null }
const readList = Schema.decodeUnknownOption(McpListOutcome)
const previewUnavailable = (): McpPreview => ({ status: "unavailable" })
const schemaUnavailable = (): McpPreview => ({ status: "schema_unavailable" })
const isApiManagedOAuth = (auth: string) => {
	const kind = Option.getOrNull(decodeStoredCredentialAuth(auth))
	return (kind?.type === "mcp_oauth" || kind?.type === "api_oauth") && kind.refresh !== undefined
}

const previewCatalog = (tools: ReadonlyArray<McpToolDescriptor>, url: string): McpPreview => {
	const catalog = isCatalogMcpServer({ url })
	const summaries = tools.map((tool) => ({
		name: tool.name,
		description: truncateText(tool.description, 4096),
		effect: toolEffect(tool, { trusted: catalog }),
	}))
	return new TextEncoder().encode(JSON.stringify(summaries)).byteLength > MAX_TOOL_LIST_BYTES
		? { status: "too_large" }
		: { status: "listed", catalog, tools: summaries }
}

const previewSchema = (
	tool: McpToolDescriptor,
	check: SessionHostShape["customToolFaults"],
): Effect.Effect<McpPreview> =>
	Effect.gen(function* () {
		const schemas = [{ name: "input", input_schema: tool.inputSchema }]
		if (tool.outputSchema !== undefined) {
			schemas.push({ name: "output", input_schema: tool.outputSchema })
		}
		const [inputFault, outputFault] = yield* check(schemas, [])
		if (inputFault !== null) {
			return schemaUnavailable()
		}
		const detail = {
			status: "schema" as const,
			name: tool.name,
			input_schema: tool.inputSchema,
			...(tool.outputSchema !== undefined && outputFault === null
				? { output_schema: tool.outputSchema }
				: {}),
		}
		return new TextEncoder().encode(JSON.stringify(detail)).byteLength > MAX_TOOL_RESULT_TEXT_LENGTH
			? schemaUnavailable()
			: detail
	})

export const OwnerOAuthApi = Effect.gen(function* () {
	const harness = yield* Cloudflare.Workers.bindWorker(SessionHostWorker)
	const tenants = yield* TenantClient
	const digest = yield* Digest.Digest
	const random = yield* SecureRandom.SecureRandom
	const mcpAuthorizationStatus = (vaultId: string, credentialId: string) =>
		safe(
			Effect.gen(function* () {
				if ((yield* credentialAccessInVault(vaultId, credentialId)) === "ended") {
					return unavailable
				}
				const credential = yield* tenants.getCredentialByVaultId(vaultId, credentialId)
				if (credential === null) {
					return unavailable
				}
				const status: OwnerOAuthStatus = yield* harness.mcpAuthorizationStatus(
					vaultId,
					credentialId,
				)
				return isApiManagedOAuth(credential.auth_json)
					? { ...status, managed_by: "api" as const }
					: status
			}),
			() => unavailable,
		)
	const currentClientSecrets = (
		vaultId: string,
		credentialId: string,
		clientId: string,
		tokenEndpoint: string,
	) =>
		safe(
			Effect.gen(function* () {
				if ((yield* credentialAccessInVault(vaultId, credentialId)) !== "held") {
					return []
				}
				const workspaceId = WorkspaceId.make(yield* tenants.resolveVaultWorkspace(vaultId))
				const { apiSignIn } = yield* Effect.promise(() => import("./ApiOAuthSignIn.ts"))
				// The secret is only for the service's own token address: a credential can name any other.
				const serves = (client: StoredOAuthClient) =>
					client.client_id === clientId &&
					apiSignIn(client.service, client.settings)?.api.token_endpoint === tokenEndpoint
				const { data } = yield* harness.listOAuthClients(
					workspaceId,
					null,
					MAX_WORKSPACE_CLIENTS,
					null,
				)
				const held = yield* Effect.forEach(
					data
						.filter(serves)
						.toSorted((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at)),
					({ service }) => harness.oauthClientForService(workspaceId, service),
				)
				return held.flatMap((found) =>
					found !== null && found.client_secret !== null && serves(found.client)
						? [found.client_secret]
						: [],
				)
			}),
			(): ReadonlyArray<string> => [],
		)
	return {
		currentClientSecrets,
		startMcpAuthorization: (request: OAuthStartRequest) => {
			let credentialId = request.credential_id
			const start = Effect.gen(function* () {
				const vaultId = VaultId.make(request.vault_id)
				const workspaceId = yield* tenants.resolveVaultWorkspace(vaultId)
				const tenant = tenants.forTenant(workspaceId)
				const vault = yield* tenant.getVault(vaultId)
				if (vault === null || vault.status !== "active") {
					return refused("unavailable", credentialId)
				}
				const target = yield* "service" in request
					? Effect.map(
							Effect.promise(() => import("./ApiOAuthSignIn.ts")),
							({ apiSignIn }) => apiSignIn(request.service, request.settings),
						)
					: Effect.try({
							try: (): SignIn => {
								const server = oauthEndpoint(request.server_url).href
								return {
									name: "",
									auth: {
										type: "static_secret",
										scope: { match: "exact", targets: [server] },
										send: BEARER_SEND,
									},
									api: null,
								}
							},
							catch: () => ({ _tag: "InvalidMcpServer" as const }),
						}).pipe(Effect.orElseSucceed(() => null))
				if (target === null) {
					return refused("invalid_server", credentialId)
				}
				const { auth, api } = target
				if (api !== null && request.client === undefined) {
					const redirect = yield* Effect.promise(async () =>
						(await import("./OAuthAuthorization.ts")).oauthRedirect(
							oauthEndpoint(request.origin).origin,
							new URL(api.authorization_endpoint).origin,
							false,
						),
					)
					return { ...refused("client_required", credentialId), redirect_uri: redirect }
				}
				if (credentialId === null) {
					const key = `oauth:${request.attempt}`
					const body =
						"service" in request
							? {
									vault_id: vaultId,
									service: request.service,
									settings: request.settings,
									display_name: request.display_name,
								}
							: {
									vault_id: vaultId,
									server_url: auth.scope.targets[0],
									display_name: request.display_name,
								}
					const identity = yield* createIdentity(digest, random, {
						resource: "vault_credential",
						key,
						scope: [vaultId],
						body,
					})
					const id = CredentialId.make(identity.id)
					const claimId = yield* credentialClaimId(vaultId, id, auth)
					const existing = yield* tenant.getActiveCredentialByUrlClaim(claimId)
					if (existing !== null && existing.id !== id) {
						return refused("already_exists", existing.id)
					}
					const created = yield* tenant.createCredential({
						id,
						workspace_id: vault.workspace_id,
						vault_id: vaultId,
						auth_json: encodeCredentialAuth(
							auth.scope.match === "prefix"
								? { type: "api_oauth", scope: auth.scope, send: auth.send }
								: { type: "mcp_oauth", mcp_server_url: auth.scope.targets[0] },
						),
						display_name: request.display_name ?? (target.name || null),
						url_claim: claimId,
						metadata_json: EMPTY_RESOURCE_METADATA,
						max_credentials: MAX_VAULT_CREDENTIALS,
						...(identity.options === undefined
							? {}
							: {
									idempotency_key_hash: identity.id,
									idempotency_fingerprint: identity.options.commandId,
								}),
					})
					if (created.status === "claim_taken") {
						return refused("already_exists", created.holder_id)
					}
					if (created.status !== "created" && created.status !== "idempotent") {
						return refused("unavailable", id)
					}
					credentialId = created.credential.id
				}
				const id = CredentialId.make(credentialId)
				const current = yield* tenant.getCredential(id)
				if (current === null || current.status !== "active" || current.vault_id !== vaultId) {
					return refused("unavailable", id)
				}
				const decoded = decodeCredentialAuth(current.auth_json)
				if (Option.isNone(decoded)) {
					return refused("unavailable", id)
				}
				if (isApiManagedOAuth(current.auth_json)) {
					return refused("changed", id)
				}
				const binding = credentialBinding(decoded.value)
				if (
					binding.match !== auth.scope.match ||
					binding.targets.length !== auth.scope.targets.length ||
					binding.targets.some((value, index) => value !== auth.scope.targets[index]) ||
					(api !== null && JSON.stringify(binding.send) !== JSON.stringify(auth.send))
				) {
					return refused("changed", id)
				}
				const result = yield* harness.startMcpAuthorization(vaultId, {
					attempt: request.attempt,
					credential: id,
					auth: decoded.value,
					nonce: request.nonce,
					state: request.state,
					browser: request.browser,
					origin: request.origin,
					scope: request.scope,
					...(request.client === undefined ? {} : { client: request.client }),
					...(api === null ? {} : { api }),
				})
				if (result.type !== "redirect") {
					return { ...result, credential_id: id }
				}
				yield* tenant.confirmCredentialStored({ vault_id: vaultId, credential_id: id })
				if ((yield* credentialAccessInVault(vaultId, id)) !== "held") {
					return refused("unavailable", id)
				}
				return { ...result, credential_id: id }
			})
			return safe(start, () => refused("failed", credentialId))
		},
		stageMcpAuthorization: (
			vaultId: string,
			id: string,
			nonce: string,
			state: string,
			code: string | null,
			issuer: string | null,
			redirect: string,
		) =>
			safe(
				harness.stageMcpAuthorization(vaultId, id, nonce, state, code, issuer, redirect),
				() => false,
			),
		confirmMcpAuthorization: (vaultId: string, id: string, nonce: string, browser: string) =>
			safe(
				harness.confirmMcpAuthorization(vaultId, id, nonce, browser),
				() =>
					({
						type: "refused",
						reason: "failed",
					}) as const,
			),
		mcpAuthorizationStatus,
		previewMcpTools: (request: McpPreviewRequest) =>
			safe(
				Effect.gen(function* () {
					const url = yield* Effect.try({
						try: () => oauthEndpoint(request.server_url).href,
						catch: () => ({ _tag: "InvalidMcpServer" as const }),
					}).pipe(Effect.orElseSucceed(() => null))
					if (url === null) {
						return { status: "invalid_server" } as const
					}
					let listed: Option.Option<McpListOutcome>
					if ("access" in request) {
						listed = Option.some(yield* harness.publicMcpList(url))
					} else {
						const { vault_id, credential_id } = request
						if ((yield* credentialAccessInVault(vault_id, credential_id, url)) !== "held") {
							return previewUnavailable()
						}
						const callId = yield* random.uuidV4()
						const result = yield* harness
							.mcpList(vault_id, credential_id, "owner-preview", url, MAX_TOOL_LIST_BYTES, callId)
							.pipe(Effect.onInterrupt(() => harness.mcpCancel(vault_id, callId)))
						listed = readList(result)
					}
					if (Option.isNone(listed)) {
						return previewUnavailable()
					}
					if (!listed.value.ok) {
						if (listed.value.tooLarge === true) {
							return { status: "too_large" } as const
						}
						if ("access" in request) {
							return previewUnavailable()
						}
						const auth = yield* mcpAuthorizationStatus(request.vault_id, request.credential_id)
						if (auth.state === "reconnect" && auth.managed_by === "api") {
							return { status: "oauth_tokens_required" } as const
						}
						return auth.state === "authorizing" || auth.state === "reconnect"
							? ({ status: "sign_in_required" } as const)
							: previewUnavailable()
					}
					const tools = listed.value.tools
					if (tools === undefined) {
						return previewUnavailable()
					}
					if (request.tool_name === undefined) {
						return previewCatalog(tools, url)
					}
					const tool = tools.find(({ name }) => name === request.tool_name)
					return tool === undefined
						? schemaUnavailable()
						: yield* previewSchema(tool, (schemas, taken) =>
								harness.customToolFaults(schemas, taken),
							)
				}).pipe(
					Effect.timeoutOption(MCP_LIST_TIMEOUT_MS),
					Effect.map(Option.getOrElse(previewUnavailable)),
				),
				previewUnavailable,
			),
	}
})
