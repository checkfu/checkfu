import { Session } from "@checkfu/domain/Session/Session.aggregate"
import { SessionId } from "@checkfu/domain/Session/Session.id"
import { SessionView } from "@checkfu/domain/Session/SessionView.view"
import { Credential } from "@checkfu/domain/Vault/Credential.aggregate"
import { CredentialId } from "@checkfu/domain/Vault/Credential.id"
import { CredentialView } from "@checkfu/domain/Vault/CredentialView.view"
import { decodeCredentialAuth } from "@checkfu/domain/Vault/VaultTypes"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import type { MachineCredentialBinding } from "./Workspace/MachineCredentials.ts"

const SESSION_VIEW_WAIT = "10 seconds"

export const MachineCredentialAccess = Effect.gen(function* () {
	const sessions = yield* SessionView
	const credentials = yield* CredentialView
	return (
		sessionId: string,
		options: { readonly wait: boolean },
	): Effect.Effect<ReadonlyArray<MachineCredentialBinding>> => {
		const id = SessionId.make(sessionId)
		const ref = Session.ref(id)
		return Effect.gen(function* () {
			const shown = Option.getOrNull(yield* sessions.get(ref))
			const session =
				shown ??
				(options.wait ? yield* sessions.waitFor(ref, { id }, { timeout: SESSION_VIEW_WAIT }) : null)
			const bound = session?.machine_credentials ?? []
			const viewed = yield* Effect.forEach(
				bound,
				(binding) =>
					Effect.map(
						credentials.get(Credential.ref(CredentialId.make(binding.credential_id))),
						(view) => ({ binding, view: Option.getOrNull(view) }),
					),
				{ concurrency: 4 },
			)
			return viewed.flatMap(({ binding, view }): ReadonlyArray<MachineCredentialBinding> => {
				if (view === null || view.vault_id !== binding.vault_id) {
					return []
				}
				const auth = Option.getOrNull(decodeCredentialAuth(view.auth))
				return auth === null || auth.scope.match !== "prefix"
					? []
					: [
							{
								credential_id: binding.credential_id,
								vault_id: binding.vault_id,
								env: binding.env,
								match: auth.scope.match,
								targets: auth.scope.targets,
							},
						]
			})
		}).pipe(Effect.orDie)
	}
})
