import * as Domain from "@alchemy.run/domain"
import { WorkspaceId } from "./Workspace.id.ts"

export class DefaultWorkspaceProtected extends Domain.Rejection(
	"DefaultWorkspaceProtected",
	{ workspace_id: WorkspaceId },
	{ httpApiStatus: 409, description: "The default workspace cannot be archived or deleted." },
) {}
