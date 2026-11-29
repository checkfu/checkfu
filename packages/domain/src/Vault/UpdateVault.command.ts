import * as Domain from "@alchemy.run/domain"
import { NonNegativeInt } from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"
import { VaultId } from "./Vault.id.ts"
import { VaultArchivedError } from "./VaultArchived.rejection.ts"
import { VaultNotFound } from "./VaultNotFound.rejection.ts"
import { NonEmptyString, VaultDisplayName } from "./VaultTypes.ts"

export class VaultRenamed extends Domain.Event("vault.renamed", {
	display_name: NonEmptyString,
	metadata: Schema.optionalKey(Schema.String),
}) {}

export class VaultConfigurationConflict extends Domain.Rejection(
	"VaultConfigurationConflict",
	{ vault_id: VaultId },
	{ httpApiStatus: 409, description: "The vault configuration changed." },
) {}

export class UpdateVault extends Domain.Command("UpdateVault", {
	input: {
		vault_id: VaultId,
		expected_configuration_version: Schema.optionalKey(NonNegativeInt),
		changes: Schema.Struct({
			display_name: Schema.optionalKey(VaultDisplayName),
			metadata: Schema.optionalKey(Schema.String),
		}),
	},
	events: [VaultRenamed],
	rejects: [VaultNotFound, VaultArchivedError, VaultConfigurationConflict],
}) {}
