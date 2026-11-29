import * as Domain from "@alchemy.run/domain"
import { NonNegativeInt } from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"
import { VaultConfigurationConflict } from "./UpdateVault.command.ts"
import { VaultId } from "./Vault.id.ts"
import { VaultNotFound } from "./VaultNotFound.rejection.ts"

export class VaultArchived extends Domain.Event("vault.archived", {
	next: Schema.String,
}) {}

export class ArchiveVault extends Domain.Command("ArchiveVault", {
	input: {
		vault_id: VaultId,
		expected_configuration_version: Schema.optionalKey(NonNegativeInt),
	},
	events: [VaultArchived],
	rejects: [VaultNotFound, VaultConfigurationConflict],
}) {}
