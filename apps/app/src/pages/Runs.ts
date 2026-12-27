import { AgentNames } from "../effect-ui/AgentNames.ts"
import { Chip, DataTable, PageHeader } from "@checkfu/ui/collection"
import type { Tone } from "@checkfu/ui/chip-styles"
import { Button, Callout } from "@checkfu/ui/controls"
import { shortId, timeAgo } from "@checkfu/ui/format"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import * as stylex from "@stylexjs/stylex"
import { Component, Head, UiSchema } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import { Schema } from "effect"
import { actionLink, routeLink } from "../effect-ui/Collection.ts"
import { hrefWith, Navigate } from "../effect-ui/Navigation.ts"
import { errorOf, listOf, valueOf } from "../effect-ui/query-result.ts"
import { RunIndexSearch } from "../effect-ui/routes.ts"
import {
	agentQuery,
	ListRunFailures,
	ListRunIndex,
	RefreshRunIndex,
} from "../effect-ui/RunIndexReads.ts"
import type { RunFailureGroup, RunIndexRow } from "../effect-ui/RunIndexReads.ts"
import { runCost, seconds } from "../session-usage-format.ts"
import { sessionPath } from "../session-navigation.ts"

const ListHeading = Html.ref("Runs.listHeading", "h2")

const styles = stylex.create({
	page: { display: "grid", gap: space.lg },
	wrap: { overflowWrap: "anywhere" },
	filters: { display: "flex", alignItems: "center", flexWrap: "wrap", gap: space.sm },
	section: { display: "grid", gap: space.sm },
})

const filters = [
	["All runs", undefined],
	["Failed", "failed"],
	["Completed", "completed"],
	["Stopped", "stopped"],
] as const

const outcomes = new Map<string, readonly [string, Tone]>([
	["completed", ["Completed", "green"]],
	["failed", ["Failed", "red"]],
	["stopped", ["Stopped", "gray"]],
	["requires_action", ["Waiting on you", "yellow"]],
])

type Search = typeof RunIndexSearch.Type
const runsPath = (search: Search) => hrefWith("/runs", search)

const Message = UiSchema.TaggedEnum({
	Navigate: { href: Schema.String },
	/** Follows a link that leaves the page with its own row or button, so the list takes the focus. */
	ShowList: { href: Schema.String },
	Refresh: {},
	More: {},
})
type Message = typeof Message.Type

export const Runs = Html.component({
	name: "Runs",
	props: RunIndexSearch,
	model: Schema.Null,
	message: Message,
	queries: {
		names: {
			query: AgentNames,
			args: ({ props, queries }) => {
				const ids = new Set(valueOf(queries.runs)?.items.map((row) => row.agent_id))
				if (props.agent_id !== undefined) {
					ids.add(props.agent_id)
				}
				return ids.size === 0 ? undefined : { ids: [...ids] }
			},
		},
		runs: { query: ListRunIndex, args: ({ props }) => props, dropPrevious: true },
		failures: { query: ListRunFailures, args: ({ props }) => props, dropPrevious: true },
	},
	restore: false,
})
	.make({
		head: () => [Head.title("Runs · Checkfu")],
		init: () => null,
		update: {
			Navigate: ($, { href }) => $.run(Navigate.make({ href })),
			ShowList: ($, { href }) =>
				$.run(
					Navigate.make({ href }),
					HtmlCommand.focus(ListHeading, () => Component.noop),
				),
			Refresh: ($) => $.run(RefreshRunIndex.make({})),
			More: ($) => $.loadMore("runs"),
		},
		view: (h) => {
			const search = h.props
			const { agent_id, agent_version } = agentQuery(search)
			const agent = {
				...(agent_id === undefined ? {} : { agent_id }),
				...(agent_version === undefined ? {} : { agent_version: String(agent_version) }),
			}
			const result = listOf(h.queries.runs, ({ items }) => items)
			const error = errorOf(h.queries.runs)
			const agentName = (id: string) => valueOf(h.queries.names)?.[id] ?? shortId(id)
			const failures = listOf(h.queries.failures, (rows) => rows)
			const failuresError = errorOf(h.queries.failures)
			const link = (href: string) => Message.Navigate({ href })
			const filtered = (next: Search) => {
				const href = runsPath(next)
				return { href, message: link(href), show: Message.ShowList({ href }) }
			}
			const filtering =
				search.status !== undefined ||
				search.agent_id !== undefined ||
				search.error_type !== undefined ||
				search.within !== undefined
			return h.div.attrs(sx(styles.page)).children(
				PageHeader(h, {
					title: "Runs",
					focus: true,
					actions: [
						Button(h, { variant: "outline" }).on("click", Message.Refresh()).children("Refresh"),
					],
				}),
				h.p
					.attrs(sx(ui.hint))
					.children(
						"Turns of your sessions. A workflow that opens no session is listed under ",
						routeLink(h, "/automations/runs", link("/automations/runs"))
							.attrs(sx(ui.underlined))
							.children("Workflow runs"),
						".",
					),
				h.nav.attrs({ ...sx(styles.filters), "aria-label": "Filter runs" }).children(
					...filters.map(([label, status]) => {
						const { href, message } = filtered({
							...(status === undefined ? {} : { status }),
							...agent,
						})
						const active =
							status === search.status &&
							search.error_type === undefined &&
							search.within === undefined
						return actionLink(h, href, message, active ? "default" : "outline")
							.attr("aria-current", active ? "page" : undefined)
							.children(label)
					}),
				),
				search.agent_id === undefined &&
					search.error_type === undefined &&
					search.within === undefined
					? null
					: h.div
							.attrs(sx(styles.filters))
							.children(
								search.agent_id === undefined
									? null
									: Chip(
											h,
											`Agent ${agentName(search.agent_id)}${agent_version === undefined ? "" : ` v${agent_version}`}`,
											"neutral",
										),
								search.error_type === undefined ? null : Chip(h, search.error_type, "red"),
								search.within === undefined ? null : Chip(h, "Last 30 days", "neutral"),
								actionLink(h, "/runs", Message.ShowList({ href: "/runs" }), "outline").children(
									"Clear filters",
								),
							),
				h.section.attrs({ ...sx(styles.section), "aria-labelledby": "run-failures" }).children(
					h.h2
						.attrs({ id: "run-failures", ...sx(ui.medium) })
						.children("Failures in the last 30 days"),
					failuresError === undefined ? null : Callout(h, "error", [failuresError.message]),
					failures === undefined
						? failuresError === undefined
							? h.p.attr("role", "status").children("Loading failures…")
							: null
						: DataTable<Message, RunFailureGroup>(h, {
								label: "Failures by error type",
								stackOnSmall: true,
								rows: failures,
								rowKey: ({ key }) => key ?? "",
								empty: "No failed runs in the last 30 days.",
								columns: [
									{
										key: "error",
										heading: "Error type",
										cell: ({ key }) => {
											if (key === null) {
												return "No error recorded"
											}
											const { href, show } = filtered({
												status: "failed",
												...agent,
												error_type: key,
												within: "30d",
											})
											return routeLink(h, href, show)
												.attrs(sx(ui.underlined, ui.medium))
												.children(key)
										},
									},
									{ key: "runs", heading: "Failed runs", cell: ({ runs }) => String(runs) },
									{
										key: "cost",
										heading: "Cost",
										cell: (group) => runCost(group.cost_micro_usd, group.unpriced_requests),
									},
									{
										key: "p90",
										heading: "p90 duration",
										style: ui.muted,
										cell: (group) => seconds(group.p90_duration_ms),
									},
								],
							}),
				),
				h.section.attrs({ ...sx(styles.section), "aria-labelledby": "run-list" }).children(
					h.h2
						.ref(ListHeading)
						.attrs({ id: "run-list", tabindex: "-1", ...sx(ui.medium) })
						.children(`Runs in the last ${search.within === undefined ? 90 : 30} days`),
					error === undefined ? null : Callout(h, "error", [error.message]),
					result === undefined
						? error === undefined
							? h.p.attr("role", "status").children("Loading runs…")
							: null
						: DataTable<Message, RunIndexRow>(h, {
								label: "Runs",
								stackOnSmall: true,
								rows: result.items,
								rowKey: ({ id }) => id,
								empty: filtering ? "No runs match these filters." : "No runs yet.",
								columns: [
									{
										key: "session",
										heading: "Run",
										cell: (row) => {
											const href = sessionPath(row.session_id, {
												turn: row.turn,
												from: runsPath(search),
											})
											return routeLink(h, href, link(href))
												.attrs(sx(ui.underlined, ui.medium))
												.children(`${shortId(row.session_id)} · turn ${row.turn}`)
										},
									},
									{
										key: "agent",
										heading: "Agent",
										cell: (row) => {
											const { href, show } = filtered({
												...(search.status === undefined ? {} : { status: search.status }),
												...(agent_id === row.agent_id ? agent : { agent_id: row.agent_id }),
												...(search.error_type === undefined
													? {}
													: { error_type: search.error_type }),
												...(search.within === undefined ? {} : { within: search.within }),
											})
											return routeLink(h, href, show)
												.attrs(sx(ui.underlined, ui.cellText))
												.attr("aria-label", `Filter to agent ${agentName(row.agent_id)}`)
												.children(`${agentName(row.agent_id)} v${row.agent_version}`)
										},
									},
									{
										key: "status",
										heading: "Outcome",
										cell: (row) => {
											const [label, tone] = outcomes.get(row.status) ?? [row.status, "gray"]
											return Chip(h, label, tone)
										},
									},
									{
										key: "reason",
										heading: "Reason",
										style: [ui.muted, styles.wrap],
										cell: (row) => row.error_type ?? row.stop_reason ?? "—",
									},
									{
										key: "cost",
										heading: "Cost",
										cell: (row) => runCost(row.cost_micro_usd, row.unpriced_requests),
									},
									{
										key: "first",
										heading: "First token",
										style: ui.muted,
										cell: (row) => seconds(row.first_token_ms),
									},
									{
										key: "finished",
										heading: "Finished",
										style: ui.muted,
										cell: (row) => timeAgo(row.finished_at),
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
				),
			)
		},
	})
	.pipe(
		Component.provide([
			AgentNames.layer,
			ListRunIndex.layer,
			ListRunFailures.layer,
			RefreshRunIndex.layer,
		]),
	)
