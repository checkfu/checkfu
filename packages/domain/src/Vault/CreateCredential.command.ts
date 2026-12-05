import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import * as SchemaTransformation from "effect/SchemaTransformation"
import { StoredResourceMetadata } from "../ResourceMetadata.ts"
import { CredentialId } from "./Credential.id.ts"
import {
	CredentialUrlClaimed,
	CredentialUrlClaimId,
	credentialUrlClaimIdSync,
} from "./CredentialUrlClaim.aggregate.ts"
import { VaultId } from "./Vault.id.ts"
import { VaultArchivedError } from "./VaultArchived.rejection.ts"
import { VaultNotFound } from "./VaultNotFound.rejection.ts"
import {
	CredentialAuthText,
	CredentialDisplayName,
	PositiveInt,
	RetainedCredentialAuth,
	StoredCredentialAuthText,
	retainedBearerAuthText,
} from "./VaultTypes.ts"

export class CredentialAttached extends Domain.Event("vault.credential_attached", {
	credential_id: CredentialId,
}) {}

const CurrentCredentialCreated = Domain.Event("vault_credential.created", {
	vault_id: VaultId,
	auth: CredentialAuthText,
	display_name: Schema.NullOr(Schema.String),
	previous: Schema.String,
	url_claim: CredentialUrlClaimId,
	metadata: StoredResourceMetadata,
})
const { url_claim: _claim, ...retainedCreationFields } = CurrentCredentialCreated.fields
const credentialCreationInput = Schema.Union([
	Schema.Struct(CurrentCredentialCreated.fields),
	Schema.Struct({
		...retainedCreationFields,
		auth: RetainedCredentialAuth,
	}),
])
const credentialCreationCodec = credentialCreationInput.pipe(
	Schema.decodeTo(
		Schema.toType(CurrentCredentialCreated),
		SchemaTransformation.transform({
			decode: (event) =>
				new CredentialCreated(
					"url_claim" in event
						? event
						: {
								...event,
								auth: retainedBearerAuthText(event.auth.mcp_server_url),
								url_claim: credentialUrlClaimIdSync(event.vault_id, event.auth.mcp_server_url),
							},
				),
			encode: (event) => event,
		}),
	),
)

export class CredentialCreated extends CurrentCredentialCreated {
	// Policies, views and replay share this same durable event tag.
	static override get ast(): typeof CurrentCredentialCreated.ast {
		return credentialCreationCodec.ast
	}
}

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
		auth: StoredCredentialAuthText,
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
