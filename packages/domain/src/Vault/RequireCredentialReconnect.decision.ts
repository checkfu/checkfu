import * as Domain from "@alchemy.run/domain"
import { Credential } from "./Credential.aggregate.ts"
import {
	CredentialReconnectRequired,
	RequireCredentialReconnect,
} from "./RequireCredentialReconnect.command.ts"
import { Vault } from "./Vault.aggregate.ts"

export class RequireCredentialReconnectDecision extends Domain.Decision(
	RequireCredentialReconnect,
	{
		reads: { vault: Vault, credential: Credential },
		keyOf: (cmd) => ({ vault: cmd.vault_id, credential: cmd.credential_id }),
		decide: ({ vault, credential }, cmd) =>
			[
				credential.state.status === "active",
				credential.state.vault_id === vault.id,
				vault.state.status === "active",
			].every((live) => live)
				? [
						credential.record(
							new CredentialReconnectRequired({ vault_id: vault.id, reason: cmd.reason }),
						),
					]
				: [],
		transitions: {
			AReconnectNoticeChangesNoCredential: ({ before, after }) =>
				[
					after.credential.status === before.credential.status,
					after.credential.custody === before.credential.custody,
					after.credential.auth === before.credential.auth,
				].every((same) => same),
		},
	},
) {}
