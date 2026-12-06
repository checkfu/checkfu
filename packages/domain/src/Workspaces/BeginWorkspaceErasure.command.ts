import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { DefaultWorkspaceProtected } from "./DefaultWorkspaceProtected.rejection.ts"
import { WorkspaceId } from "./Workspace.id.ts"
import { WorkspaceNotFound } from "./WorkspaceNotFound.rejection.ts"

export class WorkspaceErasureBegun extends Domain.Event("workspace.erasure_begun", {}) {}

export class BeginWorkspaceErasure extends Domain.Command("BeginWorkspaceErasure", {
	input: {
		workspace_id: WorkspaceId,
		allow_default: Schema.Boolean,
	},
	events: [WorkspaceErasureBegun],
	rejects: [WorkspaceNotFound, DefaultWorkspaceProtected],
}) {}
