import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { StoredResourceMetadata } from "../ResourceMetadata.ts"
import { WorkspaceArchived } from "./WorkspaceArchived.rejection.ts"
import { WorkspaceErasing } from "./WorkspaceErasing.rejection.ts"
import { WorkspaceId } from "./Workspace.id.ts"
import { WorkspaceNotFound } from "./WorkspaceNotFound.rejection.ts"
import { WorkspaceDescription, WorkspaceName } from "./WorkspaceTypes.ts"

export class WorkspaceUpdated extends Domain.Event("workspace.updated", {
	name: WorkspaceName,
	description: WorkspaceDescription,
	metadata: StoredResourceMetadata,
}) {}

export class UpdateWorkspace extends Domain.Command("UpdateWorkspace", {
	input: {
		workspace_id: WorkspaceId,
		name: Schema.NullOr(WorkspaceName),
		description: Schema.NullOr(WorkspaceDescription),
		metadata: Schema.NullOr(StoredResourceMetadata),
	},
	events: [WorkspaceUpdated],
	rejects: [WorkspaceNotFound, WorkspaceArchived, WorkspaceErasing],
}) {}
