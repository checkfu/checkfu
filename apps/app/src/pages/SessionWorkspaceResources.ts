import { sx } from "@checkfu/ui/sx"
import { Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Schema } from "effect"
import { AddKind, MountStatus, ResourceRow } from "../effect-ui/WorkspaceData.ts"
import { WorkspaceResources } from "./WorkspaceResources.ts"
import { AttachmentRecovery } from "./attachment-recovery.ts"

const styles = stylex.create({ root: { display: "contents" } })
const WorkspaceFileUpload = Component.lazy("WorkspaceFileUpload", () =>
	import("./WorkspaceFiles.ts").then(({ WorkspaceFileUpload }) => WorkspaceFileUpload),
)

const SessionResourceAction = UiSchema.TaggedEnum({
	Added: { kind: AddKind },
	Changed: { row: ResourceRow },
	Removed: { key: Schema.String },
	Retry: {},
	OpenMemory: {},
	Uploaded: { id: Schema.String },
	UploadBlocked: { blocked: Schema.Boolean },
	SignInRequired: { key: Schema.String },
})

export const SessionWorkspaceResources = Html.component({
	name: "SessionWorkspaceResources",
	props: Schema.Struct({
		resources: Schema.Array(ResourceRow),
		checks: Schema.Array(Schema.Tuple([Schema.String, MountStatus])),
		errors: Schema.Array(Schema.Tuple([Schema.String, Schema.String])),
		attachmentRecovery: AttachmentRecovery,
		canUpload: Schema.Boolean,
	}),
	model: Schema.Null,
	message: SessionResourceAction,
	events: SessionResourceAction,
	restore: false,
}).make({
	init: () => null,
	update: ($, action) => $.emit(action),
	view: (h) => {
		const { resources, checks, errors, attachmentRecovery } = h.props
		return h.div.attrs(sx(styles.root)).children(
			h.div.attrs({ id: "session-resources", tabindex: "-1" }).children(
				WorkspaceResources(h, resources, new Map(checks), new Map(errors), {
					tokens: true,
					add: (kind) => SessionResourceAction.Added({ kind }),
					change: (row) => SessionResourceAction.Changed({ row }),
					remove: (key) => SessionResourceAction.Removed({ key }),
					retry: SessionResourceAction.Retry(),
					openMemory: SessionResourceAction.OpenMemory(),
				}),
			),
			h.div
				.attrs({
					id: "session-attachment",
					tabindex: "-1",
					inert: h.props.canUpload ? undefined : "",
				})
				.children(
					WorkspaceFileUpload(h, {
						props: { mode: "attachment", attachmentRecovery },
						onEmit: {
							Uploaded: SessionResourceAction.Uploaded,
							Blocked: SessionResourceAction.UploadBlocked,
							SignInRequired: SessionResourceAction.SignInRequired,
						},
					}),
				),
		)
	},
})
