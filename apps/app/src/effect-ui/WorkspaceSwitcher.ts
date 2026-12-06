import { Button, Input, Select } from "@checkfu/ui/controls"
import { sx } from "@checkfu/ui/sx"
import { color, font, space } from "@checkfu/ui/tokens.stylex"
import * as stylex from "@stylexjs/stylex"
import { Effect, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Command, Component, Query, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { apiRequest, errorMessage, newIdempotencyKey } from "../api.ts"
import {
	DEFAULT_WORKSPACE_ID,
	getActiveWorkspaceId,
	setActiveWorkspaceId,
} from "../workspace-selection.ts"

const WorkspaceOption = Schema.Struct({
	id: Schema.String,
	name: Schema.String,
})

const styles = stylex.create({
	wrap: {
		display: "flex",
		flexDirection: "column",
		gap: space.xs,
		paddingInline: space.md,
	},
	row: {
		display: "flex",
		alignItems: "center",
		gap: space.xs,
	},
	select: {
		flex: "1",
		minWidth: 0,
		height: 30,
		fontSize: font.meta,
	},
	form: {
		display: "flex",
		flexDirection: "column",
		gap: space.xs,
	},
	input: {
		height: 30,
		fontSize: font.meta,
	},
	actions: {
		display: "flex",
		alignItems: "center",
		gap: space.xs,
	},
	error: {
		fontSize: font.meta,
		color: color.danger,
	},
})

const WorkspaceSwitcherMessage = UiSchema.TaggedEnum({
	SelectedWorkspace: { id: Schema.String },
	OpenedCreate: {},
	ClosedCreate: {},
	SubmittedCreate: { name: Schema.String },
	FailedCreate: { message: Schema.String },
})

class WorkspacesList extends Query.Service<WorkspacesList>()("dashboard/WorkspacesList", {
	args: {},
	success: Schema.Array(WorkspaceOption),
	error: Schema.String,
	staleTime: "30 seconds",
}) {
	static readonly layer = this.toLayer(() =>
		Effect.tryPromise({
			try: async () => {
				const page = await apiRequest("workspaces.list", { query: { limit: 100, order: "desc" } })
				return page.data.map(({ id, name }) => ({ id, name }))
			},
			catch: errorMessage,
		}),
	)
}

class SwitchWorkspace extends Command.Service<SwitchWorkspace>()("dashboard/SwitchWorkspace", {
	args: { id: Schema.String },
}) {
	static readonly layer = this.toLayer(({ id }) =>
		Effect.sync(() => {
			setActiveWorkspaceId(id)
			location.assign("/sessions")
		}),
	)
}

class CreateWorkspace extends Command.Service<CreateWorkspace>()("dashboard/CreateWorkspace", {
	args: { name: Schema.String },
	success: WorkspaceSwitcherMessage,
	invalidates: () => [WorkspacesList.entry({})],
}) {
	static readonly layer = this.toLayer(({ name }) =>
		Effect.tryPromise({
			try: () =>
				apiRequest("workspaces.create", {
					body: { name },
					idempotencyKey: newIdempotencyKey(),
				}),
			catch: errorMessage,
		}).pipe(
			Effect.match({
				onSuccess: (created) => WorkspaceSwitcherMessage.SelectedWorkspace({ id: created.id }),
				onFailure: (message) => WorkspaceSwitcherMessage.FailedCreate({ message }),
			}),
		),
	)
}

export const WorkspaceSwitcher = Html.component({
	name: "WorkspaceSwitcher",
	props: Schema.Struct({}),
	model: Schema.Struct({
		current: Schema.String,
		creating: Schema.Boolean,
		error: Schema.NullOr(Schema.String),
	}),
	message: WorkspaceSwitcherMessage,
	restore: false,
	queries: {
		workspaces: {
			query: WorkspacesList,
			args: () => ({}),
		},
	},
})
	.make({
		init: () => ({
			current: getActiveWorkspaceId(),
			creating: false,
			error: null,
		}),
		update: {
			SelectedWorkspace: ($, { id }) =>
				id === $.model.current
					? $.evolve({ creating: false, error: null })
					: $.evolve({ current: id, creating: false, error: null }).run(
							SwitchWorkspace.make({ id }),
						),
			OpenedCreate: ($) => $.evolve({ creating: true, error: null }),
			ClosedCreate: ($) => $.evolve({ creating: false, error: null }),
			SubmittedCreate: ($, { name }) => {
				const trimmed = name.trim()
				if (trimmed.length === 0) {
					return $.evolve({ error: "Enter a workspace name." })
				}
				return $.evolve({ error: null }).run(CreateWorkspace.make({ name: trimmed }))
			},
			FailedCreate: ($, { message }) => $.evolve({ error: message }),
		},
		view: (h, { current, creating, error }) => {
			const loaded = Option.getOrElse(AsyncResult.value(h.queries.workspaces), () => [])
			const options = [
				{ id: DEFAULT_WORKSPACE_ID, name: "Default" },
				...loaded.filter((item) => item.id !== DEFAULT_WORKSPACE_ID),
			]
			if (!options.some((item) => item.id === current)) {
				options.push({ id: current, name: current })
			}
			return h.div.attrs(sx(styles.wrap)).children(
				h.div.attrs(sx(styles.row)).children(
					Select(h, { style: styles.select })
						.attrs({ "aria-label": "Workspace", value: current })
						.on("change", ({ value }) => WorkspaceSwitcherMessage.SelectedWorkspace({ id: value }))
						.children(
							options.map((workspace) =>
								h.option
									.key(workspace.id)
									.attrs({
										value: workspace.id,
										selected: workspace.id === current ? "" : undefined,
									})
									.children(workspace.name),
							),
						),
					Button(h, { variant: "outline", size: "icon-sm" })
						.attrs({ "aria-label": creating ? "Cancel new workspace" : "New workspace" })
						.on(
							"click",
							creating
								? WorkspaceSwitcherMessage.ClosedCreate()
								: WorkspaceSwitcherMessage.OpenedCreate(),
						)
						.children(creating ? "×" : "+"),
				),
				creating
					? h.form
							.attrs(sx(styles.form))
							.on("submit", ({ fields }) =>
								WorkspaceSwitcherMessage.SubmittedCreate({ name: fields.name ?? "" }),
							)
							.children(
								Input(h, { style: styles.input }).attrs({
									name: "name",
									placeholder: "Workspace name",
									"aria-label": "New workspace name",
									required: "",
								}),
								h.div.attrs(sx(styles.actions)).children(
									Button(h, { type: "submit", size: "sm" })
										.disabled(h.isRunning(CreateWorkspace))
										.children(h.isRunning(CreateWorkspace) ? "Creating…" : "Create"),
									Button(h, { variant: "ghost", size: "sm" })
										.on("click", WorkspaceSwitcherMessage.ClosedCreate())
										.children("Cancel"),
								),
								error === null
									? null
									: h.p.attrs({ role: "alert", ...sx(styles.error) }).children(error),
							)
					: null,
			)
		},
	})
	.pipe(Component.provide([WorkspacesList.layer, SwitchWorkspace.layer, CreateWorkspace.layer]))
