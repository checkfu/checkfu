import * as Domain from "@alchemy.run/domain"
import { WorkspaceId } from "./Workspace.id.ts"
import { WorkspaceNotFound } from "./WorkspaceNotFound.rejection.ts"

export class WorkspaceErased extends Domain.Event("workspace.erased", {}) {}

export class CompleteWorkspaceErasure extends Domain.Command("CompleteWorkspaceErasure", {
	input: {
		workspace_id: WorkspaceId,
	},
	events: [WorkspaceErased],
	rejects: [WorkspaceNotFound],
}) {}
