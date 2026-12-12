import * as Context from "effect/Context"
import type * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import type { CredentialId } from "./Credential.id.ts"
import type { VaultId } from "./Vault.id.ts"
import type { CredentialAuth, CredentialSecret } from "./VaultTypes.ts"

export const CredentialSecretsUnavailable = Schema.TaggedStruct("CredentialSecretsUnavailable", {})
export type CredentialSecretsUnavailable = typeof CredentialSecretsUnavailable.Type

export interface CredentialSecretsService {
	readonly put: (args: {
		readonly vault_id: VaultId
		readonly credential_id: CredentialId
		readonly secret: CredentialSecret
		readonly auth: CredentialAuth
		readonly mode: "create" | "replace"
	}) => Effect.Effect<{ readonly refused: "erased" | null }, CredentialSecretsUnavailable>
	readonly erase: (args: {
		readonly vault_id: VaultId
		readonly credential_id: CredentialId
	}) => Effect.Effect<void, CredentialSecretsUnavailable>
	readonly seal: (args: {
		readonly vault_id: VaultId
	}) => Effect.Effect<void, CredentialSecretsUnavailable>
}

export class CredentialSecrets extends Context.Service<
	CredentialSecrets,
	CredentialSecretsService
>()("@checkfu/domain/CredentialSecrets") {
	static readonly toLayer = <E, R>(impl: Effect.Effect<CredentialSecretsService, E, R>) =>
		Layer.effect(CredentialSecrets, impl)
}
