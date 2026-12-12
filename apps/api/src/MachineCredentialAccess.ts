import { decodeCredentialAuth } from "@checkfu/domain/Vault"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import { SessionClient } from "./Session/SessionClient.ts"
import { decodeSessionExtendedContext } from "./Session/SessionSnapshotCodec.ts"
import { TenantClient } from "./Tenant/TenantClient.ts"
import type { MachineCredentialBinding } from "./Workspace/MachineCredentials.ts"

export const MachineCredentialAccess = Effect.gen(function* () {
	const sessions = yield* SessionClient
	const tenants = yield* TenantClient
	return (sessionId: string): Effect.Effect<ReadonlyArray<MachineCredentialBinding>> =>
		Effect.gen(function* () {
			const details = yield* sessions.forSession(sessionId).getDetails()
			const bound = decodeSessionExtendedContext(details.system_context_json).machine_credentials
			return yield* Effect.forEach(
				bound,
				(binding) =>
					Effect.gen(function* () {
						const credential = yield* tenants.getCredentialByVaultId(
							binding.vault_id,
							binding.credential_id,
						)
						const auth =
							credential === null
								? null
								: Option.getOrNull(decodeCredentialAuth(credential.auth_json))
						if (
							credential === null ||
							credential.vault_id !== binding.vault_id ||
							auth?.scope.match !== "prefix"
						) {
							return yield* Effect.die(
								new Error("The machine credential binding could not be resolved."),
							)
						}
						return {
							credential_id: binding.credential_id,
							vault_id: binding.vault_id,
							env: binding.env,
							match: auth.scope.match,
							targets: auth.scope.targets,
						} satisfies MachineCredentialBinding
					}),
				{ concurrency: 4 },
			)
		}).pipe(Effect.orDie)
})
