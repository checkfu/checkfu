import { focusWhenLost } from "../effect-ui/FocusOnMount.ts"
import { AgentNames } from "../effect-ui/AgentNames.ts"
import { MAX_ISSUE_NOTE_LENGTH } from "@checkfu/sdk/Limits"
import { issuesUpdate } from "@checkfu/sdk/fetch"
import { Chip, DataTable, PageHeader } from "@checkfu/ui/collection"
import type { Tone } from "@checkfu/ui/chip-styles"
import { Button, Callout, Textarea } from "@checkfu/ui/controls"
import { shortId, timeAgo } from "@checkfu/ui/format"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import * as stylex from "@stylexjs/stylex"
import { Command, Component, Head, UiSchema } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import { Effect, Record as Records, Schema } from "effect"
import { apiRequest, errorMessage } from "../api.ts"
import { actionLink, routeLink } from "../effect-ui/Collection.ts"
import { IssuesChanged, ListIssues, RefreshIssues } from "../effect-ui/IssueReads.ts"
import type { IssueRow } from "../effect-ui/IssueReads.ts"
import { hrefWith, Navigate } from "../effect-ui/Navigation.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { IssueSearch } from "../effect-ui/routes.ts"
import { sessionPath } from "../session-navigation.ts"

const styles = stylex.create({
	page: { display: "grid", gap: space.lg },
	wrap: { overflowWrap: "anywhere" },
	filters: { display: "flex", alignItems: "center", flexWrap: "wrap", gap: space.sm },
	actions: { display: "flex", flexWrap: "wrap", gap: space.xs },
})

const IssueStatus = Schema.Literals(["open", "resolved", "ignored"])
type IssueStatus = typeof IssueStatus.Type

const filters = [
	["All issues", undefined],
	["Open", "open"],
	["Resolved", "resolved"],
	["Ignored", "ignored"],
] as const

const statuses = new Map<IssueStatus, readonly [string, Tone]>([
	["open", ["Open", "red"]],
	["resolved", ["Resolved", "green"]],
	["ignored", ["Ignored", "gray"]],
])

const moves: Record<IssueStatus, ReadonlyArray<readonly [IssueStatus, string]>> = {
	open: [
		["resolved", "Resolve"],
		["ignored", "Ignore"],
	],
	resolved: [["open", "Reopen"]],
	ignored: [["open", "Reopen"]],
}

type Search = typeof IssueSearch.Type
const issuesPath = (search: Search) => hrefWith("/issues", search)

const NoteInput = Html.ref("Issues.note", "textarea")
const NoteButton = Html.ref("Issues.edit", "button")
const StatusFilter = Html.ref("Issues.status", "a")
const focusFilter = (status: IssueStatus | undefined) =>
	HtmlCommand.focus(StatusFilter.at(status ?? "all"), () => Component.noop)
const Draft = Schema.Struct({ status: IssueStatus, original: Schema.String, text: Schema.String })
const validEdit = (draft: typeof Draft.Type) =>
	draft.text !== draft.original && draft.text.length <= MAX_ISSUE_NOTE_LENGTH
const Message = UiSchema.TaggedEnum({
	Navigate: { href: Schema.String },
	/** Opens other issues in this page and moves the focus off the control that leaves with the old ones. */
	ShowIssues: { href: Schema.String, status: Schema.optional(IssueStatus) },
	Refresh: {},
	More: {},
	EditNote: { id: Schema.String },
	SetNote: { id: Schema.String, text: Schema.String },
	CancelNote: { id: Schema.String },
	ClickedStatus: { id: Schema.String, status: IssueStatus },
	Changed: {},
	FailedChange: { message: Schema.String },
})
type Message = typeof Message.Type

// One change is asked for at a time; a failed one says why until the next.
const Change = UiSchema.TaggedEnum({
	Idle: {},
	Saving: { id: Schema.String },
	Failed: { message: Schema.String },
})

class SetIssueStatus extends Command.Service<SetIssueStatus>()("dashboard/SetIssueStatus", {
	args: {
		id: Schema.String,
		status: IssueStatus,
		resolution_note: Schema.optionalKey(Schema.NullOr(Schema.String)),
	},
	success: Message,
	invalidates: () => [IssuesChanged],
}) {
	static readonly layer = this.toLayer(({ id, ...body }) =>
		Effect.promise(async (signal) => {
			try {
				await apiRequest(issuesUpdate, { path: { issue_id: id }, body, signal })
				return Message.Changed()
			} catch (error) {
				return Message.FailedChange({ message: errorMessage(error) })
			}
		}),
	)
}

export const Issues = Html.component({
	name: "Issues",
	props: IssueSearch,
	model: Schema.Struct({ change: Change, drafts: Schema.Record(Schema.String, Draft) }),
	message: Message,
	queries: {
		names: {
			query: AgentNames,
			args: ({ props, queries }) => {
				const ids = new Set(valueOf(queries.issues)?.items.map((row) => row.agent_id))
				if (props.agent_id !== undefined) {
					ids.add(props.agent_id)
				}
				return ids.size === 0 ? undefined : { ids: [...ids] }
			},
		},
		issues: { query: ListIssues, args: ({ props }) => props, dropPrevious: true },
	},
	restore: false,
})
	.make({
		head: () => [Head.title("Issues · Checkfu")],
		init: () => ({ change: Change.Idle(), drafts: {} }),
		update: {
			Navigate: ($, { href }) => $.run(Navigate.make({ href })),
			ShowIssues: ($, { href, status }) => $.run(Navigate.make({ href }), focusFilter(status)),
			Refresh: ($) => $.run(RefreshIssues.make({})),
			More: ($) => $.loadMore("issues"),
			EditNote: ($, { id }) => {
				const issue = valueOf($.queries.issues)?.items.find((row) => row.id === id)
				if (issue === undefined) {
					return $.model
				}
				const original = issue.resolution_note ?? ""
				return $.evolve({
					drafts: { ...$.model.drafts, [id]: { status: issue.status, original, text: original } },
				}).run(HtmlCommand.focus(NoteInput.at(id), () => Component.noop))
			},
			SetNote: ($, { id, text }) => {
				const draft = $.model.drafts[id]
				return draft === undefined
					? $.model
					: $.evolve({ drafts: { ...$.model.drafts, [id]: { ...draft, text } } })
			},
			CancelNote: ($, { id }) =>
				$.model.change._tag === "Saving"
					? $.model
					: $.evolve({ drafts: Records.remove($.model.drafts, id), change: Change.Idle() }).run(
							HtmlCommand.focus(NoteButton.at(id), () => Component.noop),
						),
			ClickedStatus: ($, { id, status }) => {
				const draft = $.model.drafts[id]
				const issue = valueOf($.queries.issues)?.items.find((row) => row.id === id)
				if (
					$.model.change._tag === "Saving" ||
					issue === undefined ||
					!moves[issue.status].some(([target]) => target === status) ||
					(draft !== undefined && !validEdit(draft))
				) {
					return $.model
				}
				return $.evolve({ change: Change.Saving({ id }) }).run(
					SetIssueStatus.make({
						id,
						status,
						...(draft === undefined
							? {}
							: { resolution_note: draft.text === "" ? null : draft.text }),
					}),
				)
			},
			Changed: ($) => {
				const { change, drafts } = $.model
				return change._tag === "Saving"
					? $.evolve({ change: Change.Idle(), drafts: Records.remove(drafts, change.id) }).run(
							$.props.status === undefined
								? focusWhenLost(NoteButton.at(change.id))
								: focusWhenLost(StatusFilter.at($.props.status ?? "all")),
						)
					: $.model
			},
			FailedChange: ($, { message }) => {
				const { change, drafts } = $.model
				const failed = $.evolve({ change: Change.Failed({ message }) })
				if (change._tag !== "Saving") {
					return failed
				}
				return failed.run(
					drafts[change.id] === undefined
						? focusWhenLost(NoteButton.at(change.id))
						: focusWhenLost(NoteInput.at(change.id)),
				)
			},
		},
		view: (h, { change, drafts }) => {
			const saving = change._tag === "Saving"
			const search = h.props
			const result = valueOf(h.queries.issues)
			const error = errorOf(h.queries.issues)
			const agentName = (id: string) => valueOf(h.queries.names)?.[id] ?? shortId(id)
			const link = (href: string) => Message.Navigate({ href })
			const filtered = (next: Search) => {
				const href = issuesPath(next)
				return { href, message: link(href) }
			}
			const version =
				search.agent_id === undefined
					? {}
					: {
							agent_id: search.agent_id,
							...(search.agent_version === undefined
								? {}
								: { agent_version: search.agent_version }),
						}
			const filtering =
				search.status !== undefined ||
				search.agent_id !== undefined ||
				search.agent_version !== undefined
			const issueActions = (issue: IssueRow) => {
				const { id } = issue
				const draft = drafts[id]
				const editLabel = issue.resolution_note === null ? "Add note" : "Edit note"
				const suffix = `${issue.error_type} in version ${issue.agent_version}`
				return h.div.attrs(sx(styles.actions)).children(
					...moves[issue.status].map(([status, label]) => {
						const action =
							draft === undefined
								? label
								: draft.original !== "" && draft.text === ""
									? label + " and clear note"
									: label + " and save note"
						return Button(h, { variant: "outline", size: "sm" })
							.key(status)
							.disabled(saving || (draft !== undefined && !validEdit(draft)))
							.attr("aria-label", action + " " + suffix)
							.on("click", Message.ClickedStatus({ id, status }))
							.children(action)
					}),
					draft === undefined
						? Button(h, { variant: "outline", size: "sm" })
								.key("note")
								.ref(NoteButton.at(id))
								.disabled(saving)
								.attr("aria-label", `${editLabel} for ${suffix}`)
								.on("click", Message.EditNote({ id }))
								.children(editLabel)
						: Button(h, { variant: "ghost", size: "sm" })
								.key("cancel")
								.disabled(saving)
								.on("click", Message.CancelNote({ id }))
								.children("Cancel"),
				)
			}

			return h.div.attrs(sx(styles.page)).children(
				PageHeader(h, {
					title: "Issues",
					focus: true,
					description:
						"An issue opens when an agent version's runs fail with the same error three times within a day.",
					actions: [
						Button(h, { variant: "outline" }).on("click", Message.Refresh()).children("Refresh"),
					],
				}),
				h.nav.attrs({ ...sx(styles.filters), "aria-label": "Filter issues" }).children(
					...filters.map(([label, status]) => {
						const { href, message } = filtered({
							...(status === undefined ? {} : { status }),
							...version,
						})
						const active = status === search.status
						return actionLink(h, href, message, active ? "default" : "outline")
							.ref(StatusFilter.at(status ?? "all"))
							.attr("aria-current", active ? "page" : undefined)
							.children(label)
					}),
				),
				search.agent_id === undefined
					? null
					: h.div
							.attrs(sx(styles.filters))
							.children(
								Chip(
									h,
									search.agent_version === undefined
										? `Agent ${agentName(search.agent_id)}`
										: `Agent ${agentName(search.agent_id)} v${search.agent_version}`,
									"neutral",
								),
								actionLink(
									h,
									"/issues",
									Message.ShowIssues({ href: "/issues" }),
									"outline",
								).children("Clear filters"),
							),
				change._tag === "Failed" ? Callout(h, "error", [change.message]) : null,
				error === undefined ? null : Callout(h, "error", [error.message]),
				result === undefined || (error !== undefined && result.items.length === 0)
					? error === undefined
						? h.p.attr("role", "status").children("Loading issues…")
						: null
					: DataTable<Message, IssueRow>(h, {
							label: "Issues",
							stackOnSmall: true,
							rows: result.items,
							rowKey: ({ id }) => id,
							empty: filtering ? "No issues match these filters." : "No issues yet.",
							columns: [
								{
									key: "error",
									heading: "Error",
									style: styles.wrap,
									cell: (issue) => {
										const href = hrefWith("/runs", {
											status: "failed",
											agent_id: issue.agent_id,
											agent_version: String(issue.agent_version),
											error_type: issue.error_type,
										})
										return routeLink(h, href, link(href))
											.attrs(sx(ui.underlined, ui.medium))
											.attr("aria-label", `Failed runs with ${issue.error_type}`)
											.children(issue.error_type)
									},
								},
								{
									key: "version",
									heading: "Agent version",
									cell: (issue) => {
										const href = issuesPath({
											...(search.status === undefined ? {} : { status: search.status }),
											agent_id: issue.agent_id,
											agent_version: String(issue.agent_version),
										})
										return routeLink(h, href, Message.ShowIssues({ href, status: search.status }))
											.attrs(sx(ui.underlined, ui.cellText))
											.attr(
												"aria-label",
												`Filter to agent ${agentName(issue.agent_id)} version ${issue.agent_version}`,
											)
											.children(`${agentName(issue.agent_id)} v${issue.agent_version}`)
									},
								},
								{
									key: "status",
									heading: "Status",
									cell: (issue) => {
										const [label, tone] = statuses.get(issue.status) ?? [issue.status, "gray"]
										return Chip(h, label, tone)
									},
								},
								{
									key: "count",
									heading: "Failed runs",
									cell: (issue) => String(issue.occurrences),
								},
								{
									key: "last",
									heading: "Last seen",
									style: ui.muted,
									cell: (issue) => timeAgo(issue.last_seen_at),
								},
								{
									key: "example",
									heading: "Latest run",
									cell: (issue) => {
										const [latest] = issue.example_runs
										if (latest === undefined) {
											return "—"
										}
										const href = sessionPath(latest.session_id, { from: issuesPath(search) })
										return routeLink(h, href, link(href))
											.attrs(sx(ui.underlined))
											.children(shortId(latest.session_id))
									},
								},
								{
									key: "note",
									heading: "Note",
									style: [ui.muted, styles.wrap],
									cell: (issue) => issue.resolution_note ?? "—",
								},
								{
									key: "actions",
									heading: "Actions",
									cell: (issue) => (drafts[issue.id] === undefined ? issueActions(issue) : null),
								},
							],
							rowDetail: (issue) => {
								const draft = drafts[issue.id]
								if (draft === undefined) {
									return undefined
								}
								const tooLong = draft.text.length > MAX_ISSUE_NOTE_LENGTH
								const content = h.div.attrs(sx(styles.page)).children(
									Textarea(h, { invalid: tooLong })
										.ref(NoteInput.at(issue.id))
										.attr("aria-label", "Resolution note")
										.disabled(saving)
										.value(draft.text)
										.on("input", ({ value }) => Message.SetNote({ id: issue.id, text: value })),
									tooLong
										? h.span
												.attr("role", "alert")
												.children(
													`Use at most ${MAX_ISSUE_NOTE_LENGTH.toLocaleString()} characters.`,
												)
										: null,
									draft.original !== (issue.resolution_note ?? "")
										? h.span
												.attr("role", "status")
												.children(
													issue.resolution_note === null
														? "Someone cleared the note. Saving will add your draft."
														: "Someone changed the note. Saving will replace it.",
												)
										: null,
									draft.status !== issue.status
										? h.span
												.attr("role", "status")
												.children(
													`Status changed to ${statuses.get(issue.status)?.[0] ?? issue.status}. Choose a new action.`,
												)
										: null,
									issueActions(issue),
								)
								return { content, hidden: false }
							},
						}),
				result?.more._tag === "Failed" ? Callout(h, "error", [result.more.error.message]) : null,
				result === undefined || result.more._tag === "End"
					? null
					: Button(h, { variant: "outline" })
							.disabled(result.more._tag === "Loading")
							.on("click", Message.More())
							.children("Load more"),
			)
		},
	})
	.pipe(
		Component.provide([
			AgentNames.layer,
			ListIssues.layer,
			RefreshIssues.layer,
			SetIssueStatus.layer,
		]),
	)
