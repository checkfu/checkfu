import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Schema } from "effect"
import { AddKind, MountStatus, ResourceRow } from "../effect-ui/WorkspaceData.ts"
import { WorkspaceResources } from "./WorkspaceResources.ts"

const SessionResourceAction = UiSchema.TaggedEnum({
	Added: { kind: AddKind },
	Changed: { row: ResourceRow },
	Removed: { key: Schema.String },
	Retry: {},
	OpenMemory: {},
})

export const SessionWorkspaceResources = Html.component({
	name: "SessionWorkspaceResources",
	props: Schema.Struct({
		resources: Schema.Array(ResourceRow),
		checks: Schema.Array(Schema.Tuple([Schema.String, MountStatus])),
		errors: Schema.Array(Schema.Tuple([Schema.String, Schema.String])),
	}),
	model: Schema.Null,
	message: SessionResourceAction,
	events: SessionResourceAction,
	restore: false,
}).make({
	init: () => null,
	update: ($, action) => $.emit(action),
	view: (h) => {
		const { resources, checks, errors } = h.props
		return WorkspaceResources(h, resources, new Map(checks), new Map(errors), {
			tokens: true,
			add: (kind) => SessionResourceAction.Added({ kind }),
			change: (row) => SessionResourceAction.Changed({ row }),
			remove: (key) => SessionResourceAction.Removed({ key }),
			retry: SessionResourceAction.Retry(),
			openMemory: SessionResourceAction.OpenMemory(),
		})
	},
})
