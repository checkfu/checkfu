import * as Domain from "@alchemy.run/domain"
import { WorkspaceId } from "./Workspace.id.ts"

export class WorkspaceAlreadyExists extends Domain.Rejection(
	"WorkspaceAlreadyExists",
	{ workspace_id: WorkspaceId },
	{ httpApiStatus: 409, description: "Workspace already exists." },
) {}
