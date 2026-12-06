import * as Domain from "@alchemy.run/domain"
import { WorkspaceId } from "./Workspace.id.ts"

export class WorkspaceArchived extends Domain.Rejection(
	"WorkspaceArchived",
	{ workspace_id: WorkspaceId },
	{ httpApiStatus: 409, description: "Workspace is archived and must be restored before editing." },
) {}
