import * as Domain from "@alchemy.run/domain"
import { DefaultWorkspaceProtected } from "./DefaultWorkspaceProtected.rejection.ts"
import { WorkspaceErasing } from "./WorkspaceErasing.rejection.ts"
import { WorkspaceId } from "./Workspace.id.ts"
import { WorkspaceNotFound } from "./WorkspaceNotFound.rejection.ts"

export class WorkspaceArchivedEvent extends Domain.Event("workspace.archived", {}) {}

export class ArchiveWorkspace extends Domain.Command("ArchiveWorkspace", {
	input: {
		workspace_id: WorkspaceId,
	},
	events: [WorkspaceArchivedEvent],
	rejects: [WorkspaceNotFound, WorkspaceErasing, DefaultWorkspaceProtected],
}) {}
