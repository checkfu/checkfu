import { createFetchClient, workspacesCreate, workspacesList } from "@checkfu/sdk/fetch"
import { WORKSPACE_HEADER } from "@checkfu/sdk/Schemas"
import { Button, Input } from "@checkfu/ui/controls"
import { sx } from "@checkfu/ui/sx"
import { color, font, radius, screen, space } from "@checkfu/ui/tokens.stylex"
import * as stylex from "@stylexjs/stylex"
import { Effect, Schema, Stream } from "effect"
import { Command, Component, Router, Subscription, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { ApiError, apiRequest, errorMessage, newIdempotencyKey } from "../api.ts"
import { dashboardFetch } from "../dashboard-fetch.ts"
import { hasUnsavedAgentCreateDraft } from "../agent-create-draft.ts"
import { draftDiscardDialog, modalStyles } from "./DraftDiscardDialog.ts"
import { DashboardRoute } from "./routes.ts"
import { keyWorkspace } from "../signed-in-key.ts"
import {
	DEFAULT_WORKSPACE_ID,
	getActiveWorkspaceId,
	getActiveWorkspaceName,
	setActiveWorkspaceId,
} from "../workspace-selection.ts"

const WorkspaceOption = Schema.Struct({
	id: Schema.String,
	name: Schema.String,
})

/** Every request made in a deleted workspace is refused, the list of the others included. */
const defaultWorkspaceRequest = createFetchClient({
	fetch: dashboardFetch,
	headers: { [WORKSPACE_HEADER]: DEFAULT_WORKSPACE_ID },
})

const listWorkspaces = async (cursor: string | null, deleted: boolean, signal: AbortSignal) => {
	const input = {
		query: { limit: 100, order: "desc", ...(cursor === null ? {} : { page: cursor }) },
		signal,
	} as const
	if (!deleted) {
		try {
			return { page: await apiRequest(workspacesList, input), deleted: false }
		} catch (error) {
			// 409 while the workspace is being erased, 404 after.
			if (!(error instanceof ApiError) || (error.status !== 404 && error.status !== 409)) {
				throw error
			}
		}
	}
	return { page: await defaultWorkspaceRequest(workspacesList, input), deleted: true }
}

const styles = stylex.create({
	wrap: {
		display: "flex",
		flexDirection: "column",
		gap: space.xs,
		gridColumn: "2",
		gridRow: "1",
		minWidth: 0,
		paddingInline: { default: 0, [screen.md]: space.md },
	},
	trigger: {
		width: "100%",
		justifyContent: "space-between",
		fontSize: font.meta,
	},
	only: { paddingInline: space.md, fontSize: font.meta, fontWeight: 500 },
	triggerLabel: {
		overflow: "hidden",
		textOverflow: "ellipsis",
		whiteSpace: "nowrap",
	},
	panel: {
		display: "flex",
		flexDirection: "column",
		gap: space.xs,
		padding: space.xs,
		borderRadius: radius.md,
		borderWidth: 1,
		borderStyle: "solid",
		borderColor: color.border,
		backgroundColor: { default: color.background, [screen.md]: color.controlBackground },
		position: { default: "absolute", [screen.md]: "static" },
		insetBlockStart: "100%",
		insetInline: 0,
		zIndex: 1,
		maxHeight: {
			default: "calc(100dvh - var(--dashboard-compact-header-height))",
			[screen.md]: "none",
		},
		overflowY: { default: "auto", [screen.md]: "visible" },
	},
	list: {
		display: "flex",
		flexDirection: "column",
		gap: 2,
		maxHeight: 180,
		overflowY: "auto",
	},
	option: {
		width: "100%",
		justifyContent: "flex-start",
		fontSize: font.meta,
	},
	form: {
		display: "flex",
		flexDirection: "column",
		gap: space.xs,
		paddingTop: space.xs,
		borderTopWidth: 1,
		borderTopStyle: "solid",
		borderTopColor: color.border,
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
	note: {
		paddingInline: space.md,
		paddingTop: space.xs,
		fontSize: font.meta,
		color: color.mutedText,
	},
	error: {
		fontSize: font.meta,
		color: color.danger,
	},
})

const WorkspaceSwitcherMessage = UiSchema.TaggedEnum({
	ToggledOpen: {},
	RequestedMore: {},
	LoadedWorkspaces: {
		workspaces: Schema.Array(WorkspaceOption),
		deleted: Schema.Boolean,
		nextPage: Schema.NullOr(Schema.String),
	},
	FailedLoad: { message: Schema.String },
	SelectedWorkspace: { id: Schema.String, name: Schema.String },
	CancelledSwitch: {},
	ConfirmedSwitch: {},
	OpenedCreate: {},
	ClosedCreate: {},
	SubmittedCreate: { name: Schema.String },
	FailedCreate: { message: Schema.String },
	SwitchedElsewhere: { name: Schema.String },
	ReloadRequested: {},
})

// Another tab's switch changes the workspace this tab's requests go to, so the tab stops until it reloads.
const switchedElsewhere = (current: string) =>
	Stream.fromEventListener(window, "storage").pipe(
		Stream.map(getActiveWorkspaceId),
		Stream.filter((id) => id !== current),
		Stream.map((id) =>
			WorkspaceSwitcherMessage.SwitchedElsewhere({ name: getActiveWorkspaceName(id) }),
		),
	)

class ReloadTab extends Command.Service<ReloadTab>()("dashboard/ReloadTab", {}) {
	static readonly layer = this.toLayer(() => Effect.sync(() => location.reload()))
}

class LoadWorkspaces extends Command.Service<LoadWorkspaces>()("dashboard/LoadWorkspaces", {
	args: { cursor: Schema.NullOr(Schema.String), deleted: Schema.Boolean },
	mode: "switch",
	success: WorkspaceSwitcherMessage,
}) {
	static readonly layer = this.toLayer(({ cursor, deleted }) =>
		Effect.tryPromise({
			try: async (signal) => {
				const result = await listWorkspaces(cursor, deleted, signal)
				return {
					workspaces: result.page.data
						.filter(({ status }) => status !== "erasing")
						.map(({ id, name }) => ({ id, name })),
					deleted: result.deleted,
					nextPage: result.page.next_page,
				}
			},
			catch: errorMessage,
		}).pipe(
			Effect.match({
				onSuccess: WorkspaceSwitcherMessage.LoadedWorkspaces,
				onFailure: (message) => WorkspaceSwitcherMessage.FailedLoad({ message }),
			}),
		),
	)
}

let pendingWorkspace: typeof WorkspaceOption.Type | undefined

class SwitchWorkspace extends Command.Service<SwitchWorkspace>()("dashboard/SwitchWorkspace", {
	args: WorkspaceOption.fields,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Router.Router,
			(router) => (workspace) =>
				Effect.gen(function* () {
					pendingWorkspace = workspace
					yield* router.navigate(
						DashboardRoute.printPath({ _tag: "SwitchWorkspace", params: {}, search: {} }),
						{
							replace: true,
						},
					)
				}),
		),
	)
}

class ApplyWorkspace extends Command.Service<ApplyWorkspace>()("dashboard/ApplyWorkspace", {}) {
	static readonly layer = this.toLayer(() =>
		Effect.sync(() => {
			const chosen = pendingWorkspace
			pendingWorkspace = undefined
			if (chosen !== undefined) {
				setActiveWorkspaceId(chosen.id, chosen.name)
			}
			location.replace("/sessions")
		}),
	)
}

export const WorkspaceTransition = Html.component({
	name: "WorkspaceTransition",
	props: Schema.Struct({}),
	model: Schema.Null,
	message: Schema.Never,
	restore: false,
})
	.make({
		init: ($) => $.set(null).run(ApplyWorkspace.make({})),
		update: ($) => $.model,
		view: (h) => h.p.attr("role", "status").children("Switching workspace…"),
	})
	.pipe(Component.provide(ApplyWorkspace.layer))

class CreateWorkspace extends Command.Service<CreateWorkspace>()("dashboard/CreateWorkspace", {
	args: { name: Schema.String, key: Schema.String, deleted: Schema.Boolean },
	success: WorkspaceSwitcherMessage,
}) {
	static readonly layer = this.toLayer(({ name, key, deleted }) =>
		Effect.tryPromise({
			try: () =>
				(deleted ? defaultWorkspaceRequest : apiRequest)(workspacesCreate, {
					body: { name },
					idempotencyKey: key,
				}),
			catch: errorMessage,
		}).pipe(
			Effect.match({
				onSuccess: (created) =>
					WorkspaceSwitcherMessage.SelectedWorkspace({ id: created.id, name: created.name }),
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
		currentName: Schema.String,
		deleted: Schema.Boolean,
		open: Schema.Boolean,
		creating: Schema.Boolean,
		attempt: Schema.NullOr(Schema.Struct({ name: Schema.String, key: Schema.String })),
		workspaces: Schema.Array(WorkspaceOption),
		cursors: Schema.Array(Schema.String),
		confirmSwitch: Schema.NullOr(WorkspaceOption),
		error: Schema.NullOr(Schema.String),
		switchedElsewhereTo: Schema.NullOr(Schema.String),
	}),
	message: WorkspaceSwitcherMessage,
	restore: false,
})
	.make({
		init: ($) => {
			const own = keyWorkspace()
			const current = getActiveWorkspaceId()
			const next = $.set({
				current,
				currentName: own === undefined ? getActiveWorkspaceName(current) : "",
				deleted: false,
				open: false,
				creating: false,
				attempt: null,
				workspaces: [],
				cursors: [],
				confirmSwitch: null,
				error: null,
				switchedElsewhereTo: null,
			})
			return own === undefined
				? next
				: next.run(LoadWorkspaces.make({ cursor: null, deleted: false }))
		},
		subscriptions: ({ model }) => [
			Subscription.make("workspace-switched-elsewhere", model.current, switchedElsewhere),
		],
		update: {
			ToggledOpen: ($) => {
				const open = !$.model.open
				const next = $.evolve({ open, creating: false, error: null, workspaces: [], cursors: [] })
				return open ? next.run(LoadWorkspaces.make({ cursor: null, deleted: false })) : next
			},
			RequestedMore: ($) => {
				const cursor = $.model.cursors.at(-1)
				return cursor === undefined
					? $.model
					: $.evolve({ error: null }).run(LoadWorkspaces.make({ cursor, deleted: $.model.deleted }))
			},
			LoadedWorkspaces: ($, { workspaces, deleted, nextPage }) => {
				const combined = new Map(
					[...$.model.workspaces, ...workspaces].map((item) => [item.id, item]),
				)
				if (deleted) {
					combined.delete($.model.current)
				}
				const active = combined.get($.model.current)
				const invalidPage =
					nextPage !== null && (nextPage.trim() === "" || $.model.cursors.includes(nextPage))
				return $.evolve({
					workspaces: [...combined.values()],
					cursors: nextPage === null || invalidPage ? [] : [...$.model.cursors, nextPage],
					deleted,
					currentName: active?.name ?? ($.model.currentName || $.model.current),
					error: invalidPage
						? "Could not load more workspaces. Reopen the menu to try again."
						: null,
				})
			},
			FailedLoad: ($, { message }) =>
				$.evolve({ error: message, currentName: $.model.currentName || $.model.current }),
			SelectedWorkspace: ($, workspace) => {
				const { id, name } = workspace
				const closed = $.evolve({ open: false, creating: false, attempt: null, error: null })
				if (id === $.model.current) {
					return $.evolve({ open: false, creating: false, currentName: name, error: null })
				}
				if (location.pathname === "/agents/new" && hasUnsavedAgentCreateDraft()) {
					return $.evolve({
						open: false,
						creating: false,
						attempt: null,
						confirmSwitch: { id, name },
						error: null,
					})
				}
				return closed.run(SwitchWorkspace.make({ id, name }))
			},
			CancelledSwitch: ($) => $.evolve({ confirmSwitch: null }),
			ConfirmedSwitch: ($) =>
				$.model.confirmSwitch === null
					? $.model
					: $.evolve({ confirmSwitch: null }).run(SwitchWorkspace.make($.model.confirmSwitch)),
			OpenedCreate: ($) => $.evolve({ creating: true, error: null }),
			ClosedCreate: ($) => $.evolve({ creating: false, error: null }),
			SubmittedCreate: ($, { name }) => {
				const trimmed = name.trim()
				if (trimmed.length === 0) {
					return $.evolve({ error: "Enter a workspace name." })
				}
				const { attempt } = $.model
				const submission =
					attempt?.name === trimmed ? attempt : { name: trimmed, key: newIdempotencyKey() }
				return $.evolve({ attempt: submission, error: null }).run(
					CreateWorkspace.make({ ...submission, deleted: $.model.deleted }),
				)
			},
			FailedCreate: ($, { message }) => $.evolve({ error: message }),
			SwitchedElsewhere: ($, { name }) => $.evolve({ open: false, switchedElsewhereTo: name }),
			ReloadRequested: ($) => $.run(ReloadTab.make({})),
		},
		view: (
			h,
			{
				current,
				currentName,
				deleted,
				open,
				creating,
				workspaces,
				cursors,
				error,
				confirmSwitch,
				switchedElsewhereTo,
			},
		) => {
			// The key works in this workspace only, so there is nothing to choose or create.
			if (keyWorkspace() !== undefined) {
				return h.p
					.attrs(sx(styles.only, styles.triggerLabel))
					.children(h.span.attrs({ class: "sr-only" }).children("Workspace: "), currentName)
			}
			const options = [
				{ id: DEFAULT_WORKSPACE_ID, name: "Default" },
				...workspaces.filter((item) => item.id !== DEFAULT_WORKSPACE_ID),
			]
			if (!deleted && !options.some((item) => item.id === current)) {
				options.push({ id: current, name: currentName })
			}
			const named = Map.groupBy(options, (item) => item.name)
			const label = (workspace: { readonly id: string; readonly name: string }) =>
				(named.get(workspace.name)?.length ?? 0) > 1
					? `${workspace.name} · ${workspace.id}`
					: workspace.name
			return h.div.attrs(sx(styles.wrap)).children(
				switchedElsewhereTo === null
					? null
					: h.dialog
							.attrs({
								"aria-labelledby": "workspace-elsewhere-heading",
								"aria-describedby": "workspace-elsewhere-detail",
								...sx(modalStyles.dialog),
							})
							.modal(true)
							.on("cancel", WorkspaceSwitcherMessage.ReloadRequested())
							.children(
								h.div
									.attrs(sx(modalStyles.stack))
									.children(
										h.h3
											.attrs({ id: "workspace-elsewhere-heading", ...sx(modalStyles.title) })
											.children("This tab’s workspace changed"),
										h.p
											.attrs({ id: "workspace-elsewhere-detail" })
											.children(
												`Another tab switched to ${switchedElsewhereTo}. Reload to work in ${switchedElsewhereTo}. Unsaved changes in this tab will be lost.`,
											),
										h.div
											.attrs(sx(modalStyles.actions))
											.children(
												Button(h, { size: "sm" })
													.attr("autofocus", "")
													.on("click", WorkspaceSwitcherMessage.ReloadRequested())
													.children("Reload"),
											),
									),
							),
				confirmSwitch === null
					? null
					: draftDiscardDialog(h, {
							resource: "agent",
							closing: false,
							pending: false,
							keepEditing: WorkspaceSwitcherMessage.CancelledSwitch(),
							confirm: WorkspaceSwitcherMessage.ConfirmedSwitch(),
						}),
				Button(h, { variant: "outline", size: "sm", style: styles.trigger })
					.attrs({
						"aria-label": `Workspace: ${currentName}`,
						"aria-expanded": open ? "true" : "false",
					})
					.on("click", WorkspaceSwitcherMessage.ToggledOpen())
					.children(
						h.span.attrs(sx(styles.triggerLabel)).children(currentName),
						h.span.attrs({ "aria-hidden": "true" }).children(open ? "▴" : "▾"),
					),
				open
					? h.div.attrs(sx(styles.panel)).children(
							deleted
								? h.p
										.attrs({ role: "status", ...sx(styles.note) })
										.children(`${currentName} no longer exists. Choose another workspace.`)
								: null,
							h.div.attrs(sx(styles.list)).children(
								options.map((workspace) =>
									Button(h, {
										variant: workspace.id === current ? "outline" : "ghost",
										size: "sm",
										style: styles.option,
									})
										.key(workspace.id)
										.attrs({
											"aria-current": workspace.id === current ? "true" : undefined,
										})
										.on(
											"click",
											WorkspaceSwitcherMessage.SelectedWorkspace({
												id: workspace.id,
												name: workspace.name,
											}),
										)
										.children(label(workspace)),
								),
								cursors.length === 0
									? null
									: Button(h, { variant: "ghost", size: "sm", style: styles.option })
											.key("load-more")
											.disabled(h.isRunning(LoadWorkspaces))
											.on("click", WorkspaceSwitcherMessage.RequestedMore())
											.children(h.isRunning(LoadWorkspaces) ? "Loading…" : "Load more workspaces"),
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
										)
								: Button(h, { variant: "ghost", size: "sm", style: styles.option })
										.on("click", WorkspaceSwitcherMessage.OpenedCreate())
										.children("+ New workspace"),
							error === null
								? null
								: h.p.attrs({ role: "alert", ...sx(styles.error) }).children(error),
						)
					: null,
			)
		},
	})
	.pipe(
		Component.provide([
			LoadWorkspaces.layer,
			SwitchWorkspace.layer,
			CreateWorkspace.layer,
			ReloadTab.layer,
		]),
	)
