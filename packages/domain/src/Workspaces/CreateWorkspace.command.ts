import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { StoredResourceMetadata } from "../ResourceMetadata.ts"
import { WorkspaceAlreadyExists } from "./WorkspaceAlreadyExists.rejection.ts"
import { WorkspaceId } from "./Workspace.id.ts"
import { WorkspaceDescription, WorkspaceName } from "./WorkspaceTypes.ts"

export class WorkspaceCreated extends Domain.Event("workspace.created", {
	name: WorkspaceName,
	description: WorkspaceDescription,
	metadata: StoredResourceMetadata,
	is_default: Schema.Boolean,
}) {}

export class CreateWorkspace extends Domain.Command("CreateWorkspace", {
	input: {
		workspace_id: WorkspaceId,
		name: WorkspaceName,
		description: WorkspaceDescription,
		metadata: StoredResourceMetadata,
	},
	events: [WorkspaceCreated],
	rejects: [WorkspaceAlreadyExists],
}) {}
