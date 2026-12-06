import * as Domain from "@alchemy.run/domain"
import * as Layer from "effect/Layer"
import { ListWorkspaces, ListWorkspacesLive } from "./Workspaces/ListWorkspaces.query.ts"
import { Workspace } from "./Workspaces/Workspace.aggregate.ts"
import { WorkspaceListing, WorkspaceListingLive } from "./Workspaces/WorkspaceListing.projection.ts"

export class Workspaces extends Domain.Model("Workspaces", {
	aggregates: [Workspace],
	projections: [WorkspaceListing],
	queries: [ListWorkspaces],
	sometimes: {
		AWorkspaceIsCreated: (m) => m.Workspace.some((w) => w.state.status === "active"),
		AWorkspaceIsUpdated: (m) =>
			m.Workspace.some((w) => w.state.status === "active" && w.state.revision > 1),
		AWorkspaceIsArchived: (m) => m.Workspace.some((w) => w.state.status === "archived"),
		AWorkspaceIsRestored: (m) =>
			m.Workspace.some((w) => w.state.status === "active" && w.state.revision >= 3),
		AWorkspaceBeginsErasure: (m) => m.Workspace.some((w) => w.state.status === "erasing"),
		AWorkspaceIsErased: (m) => m.Workspace.some((w) => w.state.status === "erased"),
	},
}) {}

export class WorkspacesDomainApi extends Domain.Api("WorkspacesDomainApi", {
	model: Workspaces,
	commands: [
		"CreateWorkspace",
		"UpdateWorkspace",
		"ArchiveWorkspace",
		"RestoreWorkspace",
		"BeginWorkspaceErasure",
		"CompleteWorkspaceErasure",
	],
	queries: ["ListWorkspaces"],
}) {}

export const WorkspacesHandlersLive = Layer.mergeAll(WorkspaceListingLive, ListWorkspacesLive)
