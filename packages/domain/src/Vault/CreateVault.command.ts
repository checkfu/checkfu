import * as Domain from "@alchemy.run/domain"
import { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"
import { StoredResourceMetadata } from "../ResourceMetadata.ts"
import { StoredWorkspaceId } from "../Workspaces/WorkspaceTypes.ts"
import { VaultId } from "./Vault.id.ts"
import { NonEmptyString, VaultDisplayName } from "./VaultTypes.ts"

export class VaultCreated extends Domain.Event("vault.created", {
	workspace_id: StoredWorkspaceId,
	display_name: NonEmptyString,
	metadata: StoredResourceMetadata,
}) {}

export class VaultAlreadyExists extends Domain.Rejection(
	"VaultAlreadyExists",
	{ vault_id: VaultId },
	{ httpApiStatus: 409, description: "A vault with this id already exists." },
) {}

export class CreateVault extends Domain.Command("CreateVault", {
	input: {
		vault_id: VaultId,
		workspace_id: Schema.optionalKey(WorkspaceId),
		display_name: VaultDisplayName,
		metadata: Schema.optionalKey(Schema.String),
	},
	events: [VaultCreated],
	rejects: [VaultAlreadyExists],
}) {}
