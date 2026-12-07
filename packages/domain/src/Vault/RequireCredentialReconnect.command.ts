import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { CredentialId } from "./Credential.id.ts"
import { VaultId } from "./Vault.id.ts"

const ReconnectReason = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64))

export class CredentialReconnectRequired extends Domain.Event(
	"vault_credential.reconnect_required",
	{ vault_id: VaultId, reason: ReconnectReason },
) {}

export class RequireCredentialReconnect extends Domain.Command("RequireCredentialReconnect", {
	input: { vault_id: VaultId, credential_id: CredentialId, reason: ReconnectReason },
	events: [CredentialReconnectRequired],
	rejects: [],
}) {}
