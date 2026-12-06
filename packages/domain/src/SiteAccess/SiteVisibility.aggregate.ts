import * as Domain from "@alchemy.run/domain"
import { versionedSnapshot } from "@checkfu/snapshots/VersionedSnapshot"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { ArtifactId } from "../Artifact/Artifact.id.ts"
import { StoredWorkspaceId } from "../Workspaces/WorkspaceTypes.ts"

export const SiteVisibilityMode = Schema.Literals(["public", "private"])
export type SiteVisibilityMode = typeof SiteVisibilityMode.Type

export class SiteVisibilitySet extends Domain.Event("site_visibility.set", {
	workspace_id: StoredWorkspaceId,
	visibility: SiteVisibilityMode,
}) {}

export class SiteVisibilityWorkspaceMismatch extends Domain.Rejection(
	"SiteVisibilityWorkspaceMismatch",
	{ artifact_id: ArtifactId },
	{ httpApiStatus: 404, description: "Artifact does not belong to this workspace." },
) {}

export class SetSiteVisibility extends Domain.Command("SetSiteVisibility", {
	input: {
		artifact_id: ArtifactId,
		workspace_id: StoredWorkspaceId,
		visibility: SiteVisibilityMode,
	},
	events: [SiteVisibilitySet],
	rejects: [SiteVisibilityWorkspaceMismatch],
}) {}

export const SiteVisibilityState = Schema.Struct({
	initialized: Schema.Boolean,
	workspace_id: Schema.String,
	visibility: SiteVisibilityMode,
})
export type SiteVisibilityState = typeof SiteVisibilityState.Type

export const SiteVisibilitySnapshot = versionedSnapshot({
	current: 1,
	schema: SiteVisibilityState,
})

export class SiteVisibility extends Domain.Aggregate("SiteVisibility", {
	id: ArtifactId,
	state: SiteVisibilitySnapshot,
	initial: {
		initialized: false,
		workspace_id: "",
		visibility: "public",
	},
	commands: [SetSiteVisibility],
	events: [SiteVisibilitySet],
	keyOf: (cmd) => cmd.artifact_id,
	invariants: {
		VisibilityIsKnown: (s) =>
			[s.visibility === "public", s.visibility === "private"].some((ok) => ok),
		InitializedHoldsWorkspace: (s) =>
			[
				[!s.initialized, s.workspace_id === "", s.visibility === "public"].every((ok) => ok),
				[s.initialized, s.workspace_id !== ""].every((ok) => ok),
			].some((ok) => ok),
	},
	transitions: {
		WorkspaceImmutable: ({ before, after }) =>
			[!before.initialized, after.workspace_id === before.workspace_id].some((ok) => ok),
	},
	decide: {
		SetSiteVisibility: Effect.fn(function* (state, cmd) {
			if (state.initialized && state.workspace_id !== cmd.workspace_id) {
				return yield* new SiteVisibilityWorkspaceMismatch({ artifact_id: cmd.artifact_id })
			}
			if (state.initialized && state.visibility === cmd.visibility) {
				return []
			}
			return [
				new SiteVisibilitySet({
					workspace_id: cmd.workspace_id,
					visibility: cmd.visibility,
				}),
			]
		}),
	},
	evolve: {
		"site_visibility.set": (_state, event) => ({
			initialized: true,
			workspace_id: event.workspace_id,
			visibility: event.visibility,
		}),
	},
}) {}
