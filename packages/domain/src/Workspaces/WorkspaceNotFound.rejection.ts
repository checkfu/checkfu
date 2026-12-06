import * as Domain from "@alchemy.run/domain"
import { WorkspaceId } from "./Workspace.id.ts"

export class WorkspaceNotFound extends Domain.Rejection(
	"WorkspaceNotFound",
	{ workspace_id: WorkspaceId },
	{ httpApiStatus: 404, description: "Workspace does not exist." },
) {}
