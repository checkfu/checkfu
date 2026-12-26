import { CredentialSecrets, decodeCredentialAuth } from "@checkfu/domain/Vault"
import type { CredentialSecretsUnavailable } from "@checkfu/domain/Vault"
import { WebhookEvents } from "@checkfu/domain/Webhook"
import { credentialBinding, matchesBinding } from "@checkfu/sdk/CredentialTarget"
import { WorkspaceId } from "@checkfu/sdk/Schemas"
import type { CredentialAuth } from "@checkfu/sdk/Schemas"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import type { CredentialAccess } from "../Api.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import type { OAuthStatus } from "./OAuthCalls.ts"
import type { HeldSecret, PutMode, PutOutcome } from "./SecretCustody.ts"
import type { SuppliedOAuthGrant, SuppliedOAuthSummary } from "./SuppliedOAuth.ts"
import type { ToolUrlAnswer, ToolUrlCall } from "./ToolUrlCall.ts"

export class ConnectionCallFailed extends Schema.TaggedError<
	ConnectionCallFailed,
	{ readonly brand: unique symbol }
>()("ConnectionCallFailed", { cause: Schema.Unknown }) {}

export interface ConnectionExecutorService {
	readonly put: (
		vaultId: string,
		credentialId: string,
		secret: HeldSecret,
		mode: PutMode,
	) => Effect.Effect<PutOutcome, ConnectionCallFailed>
	readonly putOAuth: (
		vaultId: string,
		credentialId: string,
		auth: CredentialAuth,
		grant: SuppliedOAuthGrant,
		mode: PutMode,
	) => Effect.Effect<PutOutcome, ConnectionCallFailed>
	readonly oauthSummary: (
		vaultId: string,
		credentialId: string,
	) => Effect.Effect<SuppliedOAuthSummary, ConnectionCallFailed>
	readonly oauthStatus: (
		vaultId: string,
		credentialId: string,
	) => Effect.Effect<Pick<OAuthStatus, "state">, ConnectionCallFailed>
	readonly erase: (
		vaultId: string,
		credentialId: string,
	) => Effect.Effect<void, ConnectionCallFailed>
	readonly seal: (vaultId: string) => Effect.Effect<void, ConnectionCallFailed>
	readonly callToolUrl?: (call: ToolUrlCall) => Effect.Effect<ToolUrlAnswer, ConnectionCallFailed>
}

export class ConnectionExecutor extends Context.Service<
	ConnectionExecutor,
	ConnectionExecutorService
>()("@checkfu/api/ConnectionExecutor") {}

export const credentialAccessInVault = (vaultId: string, credentialId: string, target?: string) =>
	Effect.gen(function* () {
		const tenants = yield* TenantClient
		const workspaceId = yield* tenants.resolveVaultWorkspace(vaultId)
		const tenant = tenants.forTenant(workspaceId)
		const credential = yield* tenant.getCredential(credentialId)
		if (credential === null || credential.vault_id !== vaultId || credential.status !== "active") {
			return "ended" satisfies CredentialAccess
		}
		if (target !== undefined) {
			const auth = decodeCredentialAuth(credential.auth_json)
			if (Option.isNone(auth) || !matchesBinding(credentialBinding(auth.value), target)) {
				return "ended" satisfies CredentialAccess
			}
		}
		const vault = yield* tenant.getVault(vaultId)
		if (vault === null || vault.status !== "active") {
			return "ended" satisfies CredentialAccess
		}
		return credential.custody === "held" ? "held" : "empty"
	})

export const requireCredentialReconnect = (
	vaultId: string,
	credentialId: string,
	epoch: number,
	reason: string,
) =>
	Effect.gen(function* () {
		const tenants = yield* TenantClient
		const webhookEvents = Option.getOrUndefined(yield* Effect.serviceOption(WebhookEvents))
		const workspaceId = yield* tenants.resolveVaultWorkspace(vaultId)
		const tenant = tenants.forTenant(workspaceId)
		const vault = yield* tenant.getVault(vaultId)
		const credential = yield* tenant.getCredential(credentialId)
		if (
			vault === null ||
			vault.status !== "active" ||
			credential === null ||
			credential.status !== "active" ||
			credential.vault_id !== vaultId
		) {
			return true
		}
		if (webhookEvents !== undefined) {
			// A failure fails this call, so the credential stays untold and is announced again.
			yield* webhookEvents.publish({
				event_id: `evt_vault_credential_reconnect_${credentialId}_${epoch}_${reason}`,
				event_type: "vault_credential.reconnect_required",
				resource_type: "vault_credential",
				resource_id: credentialId,
				vault_id: vaultId,
				workspace_id: WorkspaceId.make(vault.workspace_id),
				occurred_at: yield* Clock.currentTimeMillis,
			})
		}
		return true
	})

const UNAVAILABLE: CredentialSecretsUnavailable = { _tag: "CredentialSecretsUnavailable" }

const unavailable = (operation: string, id: string) => (error: ConnectionCallFailed) =>
	Effect.andThen(
		Effect.logError(`Credential secret not ${operation}`, id, error.cause),
		Effect.fail(UNAVAILABLE),
	)

export const CredentialSecretsLive = CredentialSecrets.toLayer(
	Effect.gen(function* () {
		const connections = yield* ConnectionExecutor
		return {
			put: (args) =>
				connections
					.put(
						args.vault_id,
						args.credential_id,
						{ auth: args.auth, token: Redacted.value(args.secret) },
						args.mode,
					)
					.pipe(Effect.catchTag("ConnectionCallFailed", unavailable("put", args.credential_id))),
			erase: (args) =>
				connections.erase(args.vault_id, args.credential_id).pipe(
					Effect.tap(() => Effect.logInfo("Credential secret erased", args.credential_id)),
					Effect.catchTag("ConnectionCallFailed", unavailable("erased", args.credential_id)),
				),
			seal: (args) =>
				connections.seal(args.vault_id).pipe(
					Effect.tap(() => Effect.logInfo("Vault secrets erased", args.vault_id)),
					Effect.catchTag("ConnectionCallFailed", unavailable("erased", args.vault_id)),
				),
		}
	}),
)

export const makeConnectionExecutorLayer = (service: ConnectionExecutorService) =>
	Layer.succeed(ConnectionExecutor, service)
