import * as Domain from "@alchemy.run/domain"
import { WorkspaceId } from "./Workspace.id.ts"

export class WorkspaceErasing extends Domain.Rejection(
	"WorkspaceErasing",
	{ workspace_id: WorkspaceId },
	{ httpApiStatus: 409, description: "Workspace erasure is already in progress." },
) {}
