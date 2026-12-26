import { Chip, DataTable, PageHeader } from "@checkfu/ui/collection"
import { Button, Callout } from "@checkfu/ui/controls"
import { shortId, timeAgo } from "@checkfu/ui/format"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import * as stylex from "@stylexjs/stylex"
import { Component, Head, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Schema } from "effect"
import {
	runFailure,
	runResult,
	runSourceLabel,
	workspaceRunLabels,
} from "../automation-run-label.ts"
import { automationRunPath, workspaceRunHistoryPath } from "../automation-run-path.ts"
import type { AutomationRunRow } from "../effect-ui/AutomationReads.ts"
import { actionLink, routeLink } from "../effect-ui/Collection.ts"
import { hrefWith, Navigate } from "../effect-ui/Navigation.ts"
import { errorOf, listOf } from "../effect-ui/query-result.ts"
import { WorkspaceRunHistorySearch } from "../effect-ui/routes.ts"
import {
	ListWorkspaceWorkflowRuns,
	RefreshWorkspaceWorkflowRuns,
} from "../effect-ui/WorkflowRunReads.ts"

const FindWorkspace = Component.lazy("WorkspaceNameFinder", () =>
	import("./WorkspaceNameFinder.ts").then(({ WorkspaceNameFinder }) => WorkspaceNameFinder),
)

const styles = stylex.create({
	filters: { display: "flex", alignItems: "center", flexWrap: "wrap", gap: space.sm },
	run: { whiteSpace: "normal", overflowWrap: "anywhere" },
})

const filters = [
	["All runs", undefined],
	["Failed", "failed"],
	["Waiting", "waiting"],
	["Completed", "succeeded"],
] as const

const Message = UiSchema.TaggedEnum({
	Navigate: { href: Schema.String },
	Refresh: {},
	More: {},
})
type Message = typeof Message.Type

export const WorkspaceWorkflowRuns = Html.component({
	name: "WorkspaceWorkflowRuns",
	props: WorkspaceRunHistorySearch,
	model: Schema.Null,
	message: Message,
	queries: {
		runs: { query: ListWorkspaceWorkflowRuns, args: ({ props }) => props, dropPrevious: true },
	},
	restore: false,
})
	.make({
		head: () => [Head.title("Workflow runs · Checkfu")],
		init: () => null,
		update: {
			Navigate: ($, { href }) => $.run(Navigate.make({ href })),
			Refresh: ($) => $.run(RefreshWorkspaceWorkflowRuns.make({})),
			More: ($) => $.loadMore("runs"),
		},
		view: (h) => {
			const { status, automation_id: automationId } = h.props
			const result = listOf(h.queries.runs, ({ items }) => items)
			const error = errorOf(h.queries.runs)
			const link = (href: string) => Message.Navigate({ href })
			const history = workspaceRunHistoryPath(status, automationId)
			const unfiltered = workspaceRunHistoryPath(status)
			const workflowName = result?.items[0]?.automation_name
			const labelFor = workspaceRunLabels(result?.items ?? [])
			return h.div.children(
				PageHeader(h, {
					title: "Workflow runs",
					focus: true,
					actions: [
						actionLink(h, "/automations", link("/automations"), "outline").children("Automations"),
						Button(h, { variant: "outline" }).on("click", Message.Refresh()).children("Refresh"),
					],
				}),
				h.nav.attrs({ ...sx(styles.filters), "aria-label": "Filter workflow runs" }).children(
					...filters.map(([label, filter]) => {
						const href = workspaceRunHistoryPath(filter, automationId)
						const active = filter === status
						return actionLink(h, href, link(href), active ? "default" : "outline")
							.attr("aria-current", active ? "page" : undefined)
							.children(label)
					}),
				),
				FindWorkspace(h, {
					props: {
						kind: "automation",
						fieldId: "run-history-workflow",
						browse: true,
						selected: automationId ?? "",
					},
					onEmit: ({ id }) => link(workspaceRunHistoryPath(status, id)),
				}),
				automationId === undefined
					? null
					: h.div
							.attrs(sx(styles.filters))
							.children(
								Chip(
									h,
									workflowName === undefined
										? `Workflow ${shortId(automationId)}`
										: `${workflowName} (${shortId(automationId)})`,
									"neutral",
								),
								actionLink(h, unfiltered, link(unfiltered), "outline").children(
									"Clear workflow filter",
								),
							),
				error === undefined ? null : Callout(h, "error", [error.message]),
				result === undefined
					? error === undefined
						? h.p.attr("role", "status").children("Loading workflow runs…")
						: null
					: DataTable<Message, AutomationRunRow>(h, {
							label: "Workflow runs",
							stackOnSmall: true,
							rows: result.items,
							rowKey: ({ id }) => id,
							empty:
								status === undefined && automationId === undefined
									? "No workflow runs yet."
									: "No runs match these filters.",
							columns: [
								{
									key: "run",
									heading: "Workflow",
									style: styles.run,
									cell: (row) => {
										const href = hrefWith(automationRunPath(row.automation_id, row.run), {
											from: history,
										})
										const workflow = workspaceRunHistoryPath(status, row.automation_id)
										return h.div
											.attrs(sx(styles.filters))
											.children(
												routeLink(h, href, link(href))
													.attrs(sx(ui.underlined, ui.medium))
													.children(labelFor(row)),
												automationId === undefined
													? routeLink(h, workflow, link(workflow))
															.attrs(sx(ui.underlined, ui.muted))
															.attr("aria-label", "Filter to this workflow")
															.children("Filter to this workflow")
													: null,
											)
									},
								},
								{
									key: "status",
									heading: "Status",
									cell: (row) => {
										const [label, tone] = runResult(row)
										const failure = runFailure(row)
										return failure === null
											? Chip(h, label, tone)
											: [Chip(h, label, tone), h.p.attrs(sx(ui.hint)).children(failure)]
									},
								},
								{
									key: "trigger",
									heading: "Trigger",
									cell: ({ trigger, incoming }) =>
										trigger.type === "schedule"
											? "Schedule"
											: runSourceLabel(trigger.type, incoming),
								},
								{
									key: "created",
									heading: "Created",
									style: ui.muted,
									cell: (row) => timeAgo(row.created_at),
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
	.pipe(Component.provide([ListWorkspaceWorkflowRuns.layer, RefreshWorkspaceWorkflowRuns.layer]))
