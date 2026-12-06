import * as Cloudflare from "@alchemy.run/cloudflare"
import { truncateText } from "@checkfu/sdk/Schemas"
import { ConfirmCredentialStored } from "@checkfu/domain/Vault/ConfirmCredentialStored.command"
import { ConfirmCredentialStoredDecision } from "@checkfu/domain/Vault/ConfirmCredentialStored.decision"
import { CreateCredential } from "@checkfu/domain/Vault/CreateCredential.command"
import { CreateCredentialDecision } from "@checkfu/domain/Vault/CreateCredential.decision"
import { Credential } from "@checkfu/domain/Vault/Credential.aggregate"
import { CredentialId } from "@checkfu/domain/Vault/Credential.id"
import {
	CredentialUrlClaim,
	credentialClaimId,
} from "@checkfu/domain/Vault/CredentialUrlClaim.aggregate"
import { Vault } from "@checkfu/domain/Vault/Vault.aggregate"
import { VaultId } from "@checkfu/domain/Vault/Vault.id"
import {
	decodeCredentialAuth,
	decodeStoredCredentialAuth,
	encodeCredentialAuth,
} from "@checkfu/domain/Vault/VaultTypes"
import { BEARER_SEND, credentialBinding } from "@checkfu/sdk/CredentialTarget"
import type { CredentialAuth } from "@checkfu/sdk/Schemas"
import * as Cause from "effect/Cause"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { createIdentity } from "../Http/HttpHelpers.ts"
import { SessionHostWorker } from "../Harness/SessionHost.ts"
import type { SessionHostShape } from "../Harness/SessionHost.ts"
import { MAX_TOOL_LIST_BYTES, MCP_LIST_TIMEOUT_MS, McpListOutcome } from "@checkfu/harnesses/mcp"
import type { McpToolDescriptor } from "@checkfu/harnesses/mcp"
import { MAX_TOOL_RESULT_TEXT_LENGTH } from "@checkfu/harnesses/session-protocol"
import { credentialAccessInVault } from "./CredentialCustody.ts"
import type { McpPreview, McpPreviewRequest } from "./McpPreview.ts"
import { oauthEndpoint } from "./OAuthHttp.ts"
import type { OAuthStartRequest, OAuthStartResult, OwnerOAuthStatus } from "./OAuthCalls.ts"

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
const readList = Schema.decodeUnknownOption(McpListOutcome)
const previewUnavailable = (): McpPreview => ({ status: "unavailable" })
const schemaUnavailable = (): McpPreview => ({ status: "schema_unavailable" })
const isApiManagedOAuth = (auth: string) => {
	const kind = Option.getOrNull(decodeStoredCredentialAuth(auth))
	return kind?.type === "mcp_oauth" && kind.refresh !== undefined
}

const previewCatalog = (tools: ReadonlyArray<McpToolDescriptor>): McpPreview => {
	const summaries = tools.map(({ name, description }) => ({
		name,
		description: truncateText(description, 4096),
	}))
	return new TextEncoder().encode(JSON.stringify(summaries)).byteLength > MAX_TOOL_LIST_BYTES
		? { status: "too_large" }
		: { status: "listed", tools: summaries }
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
	const vaults = yield* Vault
	const credentials = yield* Credential
	const claims = yield* CredentialUrlClaim
	const creates = yield* CreateCredentialDecision
	const stored = yield* ConfirmCredentialStoredDecision
	const digest = yield* Digest.Digest
	const random = yield* SecureRandom.SecureRandom
	const mcpAuthorizationStatus = (vaultId: string, credentialId: string) =>
		safe(
			Effect.gen(function* () {
				if ((yield* credentialAccessInVault(vaultId, credentialId)) === "ended") {
					return unavailable
				}
				const credential = yield* credentials.get(CredentialId.make(credentialId))
				const status: OwnerOAuthStatus = yield* harness.mcpAuthorizationStatus(
					vaultId,
					credentialId,
				)
				return isApiManagedOAuth(credential.auth)
					? { ...status, managed_by: "api" as const }
					: status
			}),
			() => unavailable,
		)
	return {
		startMcpAuthorization: (request: OAuthStartRequest) => {
			let credentialId = request.credential_id
			const start = Effect.gen(function* () {
				const vaultId = VaultId.make(request.vault_id)
				if ((yield* vaults.get(vaultId)).status !== "active") {
					return refused("unavailable", credentialId)
				}
				const server = yield* Effect.try({
					try: () => oauthEndpoint(request.server_url).href,
					catch: () => ({ _tag: "InvalidMcpServer" as const }),
				}).pipe(Effect.orElseSucceed(() => null))
				if (server === null) {
					return refused("invalid_server", credentialId)
				}
				if (credentialId === null) {
					const auth: CredentialAuth = {
						type: "static_secret",
						scope: { match: "exact", targets: [server] },
						send: BEARER_SEND,
					}
					const identity = yield* createIdentity(digest, random, {
						resource: "vault_credential",
						prefix: "vcrd",
						key: `oauth:${request.attempt}`,
						scope: [vaultId],
						body: { vault_id: vaultId, server_url: server, display_name: request.display_name },
					})
					const id = CredentialId.make(identity.id)
					const claimId = yield* credentialClaimId(vaultId, id, auth)
					const existing = yield* claims.get(claimId)
					if (existing.holder !== "" && existing.holder !== id) {
						return refused("already_exists", existing.holder)
					}
					yield* creates.send(
						new CreateCredential({
							vault_id: vaultId,
							credential_id: id,
							auth: encodeCredentialAuth({ type: "mcp_oauth", mcp_server_url: server }),
							display_name: request.display_name,
							url_claim: claimId,
						}),
						identity.options,
					)
					credentialId = id
				}
				const id = CredentialId.make(credentialId)
				const current = yield* credentials.get(id)
				if (current.status !== "active" || current.vault_id !== vaultId) {
					return refused("unavailable", id)
				}
				const decoded = decodeCredentialAuth(current.auth)
				if (Option.isNone(decoded)) {
					return refused("unavailable", id)
				}
				if (isApiManagedOAuth(current.auth)) {
					return refused("changed", id)
				}
				const binding = credentialBinding(decoded.value)
				if (
					binding.match !== "exact" ||
					binding.targets.length !== 1 ||
					binding.targets[0] !== server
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
				})
				if (result.type !== "redirect") {
					return { ...result, credential_id: id }
				}
				yield* stored.send(new ConfirmCredentialStored({ vault_id: vaultId, credential_id: id }))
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
						return previewCatalog(tools)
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
