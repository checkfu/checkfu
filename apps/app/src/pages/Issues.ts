import { issuesUpdate } from "@checkfu/sdk/fetch"
import { Chip, DataTable, PageHeader } from "@checkfu/ui/collection"
import type { Tone } from "@checkfu/ui/chip-styles"
import { Button, Callout } from "@checkfu/ui/controls"
import { shortId, timeAgo } from "@checkfu/ui/format"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import * as stylex from "@stylexjs/stylex"
import { Command, Component, Head, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Effect, Schema } from "effect"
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

const Message = UiSchema.TaggedEnum({
	Navigate: { href: Schema.String },
	Refresh: {},
	More: {},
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
	args: { id: Schema.String, status: IssueStatus },
	success: Message,
	invalidates: () => [IssuesChanged],
}) {
	static readonly layer = this.toLayer(({ id, status }) =>
		Effect.promise(async (signal) => {
			try {
				await apiRequest(issuesUpdate, { path: { issue_id: id }, body: { status }, signal })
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
	model: Schema.Struct({ change: Change }),
	message: Message,
	queries: {
		issues: { query: ListIssues, args: ({ props }) => props, dropPrevious: true },
	},
	restore: false,
})
	.make({
		head: () => [Head.title("Issues · Checkfu")],
		init: () => ({ change: Change.Idle() }),
		update: {
			Navigate: ($, { href }) => $.run(Navigate.make({ href })),
			Refresh: ($) => $.run(RefreshIssues.make({})),
			More: ($) => $.loadMore("issues"),
			ClickedStatus: ($, { id, status }) =>
				$.model.change._tag === "Saving"
					? $.model
					: $.evolve({ change: Change.Saving({ id }) }).run(SetIssueStatus.make({ id, status })),
			Changed: ($) => $.evolve({ change: Change.Idle() }),
			FailedChange: ($, { message }) => $.evolve({ change: Change.Failed({ message }) }),
		},
		view: (h, { change }) => {
			const search = h.props
			const result = valueOf(h.queries.issues)
			const error = errorOf(h.queries.issues)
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
										? `Agent ${shortId(search.agent_id)}`
										: `Agent ${shortId(search.agent_id)} v${search.agent_version}`,
									"neutral",
								),
								actionLink(h, "/issues", link("/issues"), "outline").children("Clear filters"),
							),
				change._tag === "Failed" ? Callout(h, "error", [change.message]) : null,
				error === undefined ? null : Callout(h, "error", [error.message]),
				result === undefined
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
										const { href, message } = filtered({
											...(search.status === undefined ? {} : { status: search.status }),
											agent_id: issue.agent_id,
											agent_version: String(issue.agent_version),
										})
										return routeLink(h, href, message)
											.attrs(sx(ui.underlined))
											.attr(
												"aria-label",
												`Filter to agent ${issue.agent_id} version ${issue.agent_version}`,
											)
											.children(`${shortId(issue.agent_id)} v${issue.agent_version}`)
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
									cell: (issue) =>
										h.div.attrs(sx(styles.actions)).children(
											...moves[issue.status].map(([status, label]) =>
												Button(h, { variant: "outline", size: "sm" })
													.disabled(change._tag === "Saving")
													.attr(
														"aria-label",
														`${label} ${issue.error_type} in version ${issue.agent_version}`,
													)
													.on("click", Message.ClickedStatus({ id: issue.id, status }))
													.children(label),
											),
										),
								},
							],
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
	.pipe(Component.provide([ListIssues.layer, RefreshIssues.layer, SetIssueStatus.layer]))
