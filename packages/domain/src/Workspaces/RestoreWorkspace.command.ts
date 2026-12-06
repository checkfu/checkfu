import * as Domain from "@alchemy.run/domain"
import { WorkspaceErasing } from "./WorkspaceErasing.rejection.ts"
import { WorkspaceId } from "./Workspace.id.ts"
import { WorkspaceNotFound } from "./WorkspaceNotFound.rejection.ts"

export class WorkspaceRestored extends Domain.Event("workspace.restored", {}) {}

export class RestoreWorkspace extends Domain.Command("RestoreWorkspace", {
	input: {
		workspace_id: WorkspaceId,
	},
	events: [WorkspaceRestored],
	rejects: [WorkspaceNotFound, WorkspaceErasing],
}) {}
