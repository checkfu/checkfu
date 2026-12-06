import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { StoredResourceMetadata } from "../ResourceMetadata.ts"
import { StoredWorkspaceId } from "../Workspaces/WorkspaceTypes.ts"
import { CredentialId } from "./Credential.id.ts"
import { CredentialUrlClaimed, CredentialUrlClaimId } from "./CredentialUrlClaim.aggregate.ts"
import { VaultId } from "./Vault.id.ts"
import { VaultArchivedError } from "./VaultArchived.rejection.ts"
import { VaultNotFound } from "./VaultNotFound.rejection.ts"
import { CredentialAuthText, CredentialDisplayName, PositiveInt } from "./VaultTypes.ts"

export class CredentialAttached extends Domain.Event("vault.credential_attached", {
	credential_id: CredentialId,
}) {}

export class CredentialCreated extends Domain.Event("vault_credential.created", {
	workspace_id: StoredWorkspaceId,
	vault_id: VaultId,
	auth: CredentialAuthText,
	display_name: Schema.NullOr(Schema.String),
	previous: Schema.String,
	url_claim: CredentialUrlClaimId,
	metadata: StoredResourceMetadata,
}) {}

export class CredentialAlreadyExists extends Domain.Rejection(
	"CredentialAlreadyExists",
	{ credential_id: CredentialId },
	{ httpApiStatus: 409, description: "A credential with this id already exists." },
) {}

export class CredentialLimitReached extends Domain.Rejection(
	"CredentialLimitReached",
	{ vault_id: VaultId, limit: PositiveInt },
	{ httpApiStatus: 409, description: "The vault already holds its maximum number of credentials." },
) {}

export class CredentialClaimTaken extends Domain.Rejection(
	"CredentialClaimTaken",
	{ vault_id: VaultId, credential_id: CredentialId, url_claim: CredentialUrlClaimId },
	{ httpApiStatus: 409, description: "This Vault credential claim has an active owner." },
) {}

export class CreateCredential extends Domain.Command("CreateCredential", {
	input: {
		vault_id: VaultId,
		credential_id: CredentialId,
		auth: CredentialAuthText,
		display_name: Schema.NullOr(CredentialDisplayName),
		url_claim: CredentialUrlClaimId,
		metadata: Schema.optionalKey(Schema.String),
	},
	events: [CredentialAttached, CredentialCreated, CredentialUrlClaimed],
	rejects: [
		VaultNotFound,
		VaultArchivedError,
		CredentialAlreadyExists,
		CredentialLimitReached,
		CredentialClaimTaken,
	],
}) {}
