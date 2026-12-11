import { Session, SessionView, SessionId } from "@checkfu/domain/Session"
import { decodeCredentialAuth } from "@checkfu/domain/Vault"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import { TenantClient } from "./Tenant/TenantClient.ts"
import type { MachineCredentialBinding } from "./Workspace/MachineCredentials.ts"

const SESSION_VIEW_WAIT = "10 seconds"

export const MachineCredentialAccess = Effect.gen(function* () {
	const sessions = yield* SessionView
	const tenants = yield* TenantClient
	return (sessionId: string): Effect.Effect<ReadonlyArray<MachineCredentialBinding>> => {
		const id = SessionId.make(sessionId)
		const ref = Session.ref(id)
		return Effect.gen(function* () {
			const shown = Option.getOrNull(yield* sessions.get(ref))
			const session =
				shown ?? (yield* sessions.waitFor(ref, { id }, { timeout: SESSION_VIEW_WAIT }))
			if (session === null) {
				return yield* Effect.die(new Error("The session's machine credentials could not be read."))
			}
			const bound = session.machine_credentials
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
	}
})
