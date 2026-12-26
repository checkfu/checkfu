import {
	workspacesMembersList,
	workspacesMembersDelete,
	workspacesMembersUpdate,
} from "@checkfu/sdk/fetch"
import { DataTable, PageHeader } from "@checkfu/ui/collection"
import { Button, Callout, Select } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import * as stylex from "@stylexjs/stylex"
import { Command, Component, Head, Query, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Effect, Schema } from "effect"
import { apiRequest, errorMessage } from "../api.ts"
import { CollectionError, collectionError } from "../effect-ui/Collection.ts"
import { FocusOnMount } from "../effect-ui/FocusOnMount.ts"
import { retryButton } from "../effect-ui/RetryButton.ts"
import { errorOf, listOf, valueOf } from "../effect-ui/query-result.ts"
import { getActiveWorkspaceId } from "../workspace-selection.ts"

const styles = stylex.create({ role: { minWidth: "8rem" } })

const Updated = Query.Tag("dashboard/Members")
const roles = ["viewer", "member", "admin", "owner"] as const
const roleLabels = { viewer: "Viewer", member: "Member", admin: "Admin", owner: "Owner" }
const Role = Schema.Literals(roles)
const isRole = Schema.is(Role)
const Member = Schema.Struct({
	id: Schema.String,
	display_name: Schema.String,
	identifier: Schema.String,
	role: Role,
})
class Directory extends Query.Service<Directory>()("dashboard/Directory", {
	args: {},
	success: Schema.Array(Member),
	error: CollectionError,
	tags: [Updated],
	staleTime: 0,
}) {
	static readonly layer = this.toLayer(() =>
		Effect.tryPromise({
			try: async (signal) =>
				(
					await apiRequest(workspacesMembersList, {
						path: { workspace_id: getActiveWorkspaceId() },
						signal,
					})
				).members,
			catch: collectionError,
		}),
	)
}
const Change = UiSchema.TaggedEnum({
	Role: { id: Schema.String, role: Role },
	Remove: { id: Schema.String },
})
const State = UiSchema.TaggedEnum({
	Idle: {},
	Confirm: { change: Change },
	Saving: { done: Schema.String },
	Failed: { message: Schema.String },
})
const Message = UiSchema.TaggedEnum({
	Choose: { id: Schema.String, value: Schema.String },
	Remove: { id: Schema.String },
	Cancel: {},
	Retry: {},
	Save: {},
	Saved: {},
	Failed: { message: Schema.String },
})
class Save extends Command.Service<Save>()("dashboard/ChangeMember", {
	args: { change: Change },
	success: Message,
	invalidates: () => [Updated],
}) {
	static readonly layer = this.toLayer(({ change }) =>
		Effect.promise(async (signal) => {
			try {
				const path = { workspace_id: getActiveWorkspaceId(), member_id: change.id }
				if (change._tag === "Remove") {
					await apiRequest(workspacesMembersDelete, { path, signal })
				} else {
					await apiRequest(workspacesMembersUpdate, { path, body: { role: change.role }, signal })
				}
				return Message.Saved()
			} catch (error) {
				return Message.Failed({ message: errorMessage(error) })
			}
		}),
	)
}
class Reload extends Command.Service<Reload>()("dashboard/ReloadMembers", {
	args: {},
	invalidates: () => [Updated],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}
const questionId = "member-change-question"
export const Members = Html.component({
	name: "Members",
	props: Schema.Struct({}),
	model: Schema.Struct({ state: State, done: Schema.String }),
	message: Message,
	restore: false,
	queries: { directory: { query: Directory, args: () => ({}) } },
})
	.make({
		head: () => [Head.title("Members · Checkfu")],
		init: () => ({ state: State.Idle(), done: "" }),
		update: {
			Choose: ($, { id, value }) =>
				isRole(value)
					? $.evolve({ state: State.Confirm({ change: Change.Role({ id, role: value }) }) })
					: $.model,
			Remove: ($, { id }) => $.evolve({ state: State.Confirm({ change: Change.Remove({ id }) }) }),
			Retry: ($) => $.run(Reload.make({})),
			Cancel: ($) => $.evolve({ state: State.Idle() }),
			Save: ($) => {
				if ($.model.state._tag !== "Confirm") {
					return $.model
				}
				const { change } = $.model.state
				const member =
					valueOf($.queries.directory)?.find(({ id }) => id === change.id)?.identifier ??
					"the member"
				const done =
					change._tag === "Remove"
						? `Removed ${member}.`
						: `${member} is now ${roleLabels[change.role]}.`
				return $.evolve({ state: State.Saving({ done }), done: "" }).run(Save.make({ change }))
			},
			Saved: ($) =>
				$.model.state._tag === "Saving"
					? $.set({ state: State.Idle(), done: $.model.state.done })
					: $.model,
			Failed: ($, { message }) => $.evolve({ state: State.Failed({ message }) }),
		},
		view: (h, { state, done }) => {
			const rows = listOf(h.queries.directory, (rows) => rows)
			const error = errorOf(h.queries.directory)
			const pending = state._tag === "Confirm" ? state.change : null
			const busy = state._tag === "Saving"
			return h.div.children(
				PageHeader(h, { title: "Members", focus: true }),
				h.p.children(
					"Only the deployment’s root API key can see and change members. Invite a person with ",
					h.code.children("checkfu workspaces:invites create --help"),
					", or add one with ",
					h.code.children("checkfu workspaces:members create --help"),
					".",
				),
				error === undefined
					? null
					: Callout(h, "error", [error.message, " ", retryButton(h, error, Message.Retry())]),
				h.p
					.attrs({ role: "status", ...sx(done === "" ? ui.visuallyHidden : ui.hint) })
					.children(done),
				state._tag === "Failed" ? Callout(h, "error", [state.message]) : null,
				rows === undefined
					? error === undefined
						? h.p.attr("role", "status").children("Loading members…")
						: null
					: DataTable(h, {
							label: "Members",
							stackOnSmall: true,
							rows,
							rowKey: (row) => row.id,
							empty: "No members in this workspace.",
							columns: [
								{
									key: "name",
									heading: "Name",
									cell: (row) => h.span.attrs(sx(ui.cellText)).children(row.display_name),
								},
								{
									key: "identifier",
									heading: "Identifier",
									cell: (row) => h.span.attrs(sx(ui.cellText)).children(row.identifier),
								},
								{
									key: "role",
									heading: "Role",
									cell: ({ id, identifier, role }) =>
										Select(h, { style: styles.role })
											.attr("aria-label", "Role for " + identifier)
											.disabled(busy || pending !== null)
											.value(pending?._tag === "Role" && pending.id === id ? pending.role : role)
											.on("change", ({ value }) => Message.Choose({ id, value }))
											.children(
												roles.map((r) => h.option.key(r).attr("value", r).children(roleLabels[r])),
											),
								},
								{
									key: "actions",
									heading: "Access",
									cell: ({ id, identifier }) =>
										pending?.id === id
											? h.div
													.attrs({ role: "group", tabindex: "-1", "aria-labelledby": questionId })
													.onMount(FocusOnMount({ enabled: true, onlyWhenUnfocused: true }))
													.children(
														h.p
															.attr("id", questionId)
															.children(
																pending._tag === "Remove"
																	? "Remove " + identifier + " and disable their member keys?"
																	: "Change " +
																			identifier +
																			" to " +
																			roleLabels[pending.role] +
																			"?",
															),
														Button(h, { size: "sm" })
															.on("click", Message.Save())
															.children(
																pending._tag === "Remove" ? "Confirm removal" : "Save role",
															),
														Button(h, { size: "sm", variant: "outline" })
															.on("click", Message.Cancel())
															.children("Cancel"),
													)
											: Button(h, { size: "sm", variant: "outline" })
													.disabled(busy || pending !== null)
													.on("click", Message.Remove({ id }))
													.children("Remove"),
								},
							],
						}),
			)
		},
	})
	.pipe(Component.provide([Directory.layer, Reload.layer, Save.layer]))
