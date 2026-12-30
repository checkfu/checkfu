import { Chip, DataTable } from "@checkfu/ui/collection"
import { Button } from "@checkfu/ui/controls"
import type { AutomationRunStatus } from "@checkfu/sdk/AutomationRuns"
import type { AutomationRunStep } from "@checkfu/sdk/Schemas"
import { timeAgo } from "@checkfu/ui/format"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, space } from "@checkfu/ui/tokens.stylex"
import { Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Schema } from "effect"
import { firingLabel } from "../automation-firing-label.ts"
import { RunHistoryFilter } from "../automation-run-filter.ts"
import { automationLinks } from "../automation-catalog-navigation.ts"
import { missingValues, runFailure, runResult, runSourceLabel } from "../automation-run-label.ts"
import { automationRunHistoryAnchor } from "../automation-run-path.ts"
import { AutomationRunRow, RunPage } from "../effect-ui/AutomationReads.ts"
import { routeLink } from "../effect-ui/Collection.ts"
import { FocusFragmentTarget } from "../effect-ui/FocusOnMount.ts"
import { loadingPart } from "../effect-ui/loadingPart.ts"
import { accessFailure, mayWrite, ReadRole, RetryRole } from "../effect-ui/WorkspaceRole.ts"
import { rerunButton } from "./AutomationRunAttempt.ts"

const styles = stylex.create({
	stack: { display: "flex", flexDirection: "column", gap: space.md },
	row: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: space.md },
	runCards: {
		display: "grid",
		listStyle: "none",
		margin: 0,
		padding: 0,
	},
	runCard: {
		display: "grid",
		gap: space.sm,
		paddingBlock: space.lg,
		borderTop: `1px solid ${color.border}`,
		overflowWrap: "anywhere",
	},
	runCardHeader: { justifyContent: "space-between" },
	runTime: { whiteSpace: "nowrap" },
	runDetails: { whiteSpace: "normal", overflowWrap: "anywhere" },
	runResultPreview: {
		maxWidth: "min(100%, 32ch)",
		whiteSpace: "nowrap",
		overflow: "hidden",
		textOverflow: "ellipsis",
	},
})
const RunPath = Component.lazy("AutomationRunPath", () =>
	import("./AutomationRunPath.ts").then(({ AutomationRunPath }) => AutomationRunPath),
)
const pathId = (run: number) => `automation-run-path-${run}`
const runIsInProgress = (status: AutomationRunStatus) => status === "queued" || status === "running"

const WaitResolution = Schema.Literals(["approved", "declined", "cancelled"])
const fields = {
	Link: { href: Schema.String },
	TogglePath: { id: Schema.String, open: Schema.Boolean },
	Rerun: { runId: Schema.String, start: Schema.String },
	ResolveWait: {
		run: Schema.Finite,
		runId: Schema.String,
		node: Schema.NullOr(Schema.String),
		visit: Schema.optionalKey(Schema.Int),
		resolution: WaitResolution,
	},
}
const Event = UiSchema.TaggedEnum(fields)
const Message = UiSchema.TaggedEnum({ ...fields, RetryAccess: {} })
const skipReason = (step: AutomationRunStep | undefined) =>
	step === undefined
		? "Workflow ended before starting a session."
		: `Skipped at ${step.node} · ${step.exit ?? "ended"}${step.probability === undefined ? "" : ` (${step.probability.toFixed(2)})`}`

export const AutomationRunHistoryRows = Html.component({
	name: "AutomationRunHistoryRows",
	props: Schema.Struct({
		automation: Schema.String,
		from: Schema.optionalKey(Schema.String),
		start: Schema.String,
		replayAgent: Schema.optionalKey(Schema.String),
		filter: RunHistoryFilter,
		zone: Schema.String,
		rows: Schema.Array(AutomationRunRow),
		pages: Schema.Array(RunPage),
		requested: Schema.NullOr(AutomationRunRow),
		controlsBlocked: Schema.Boolean,
		archived: Schema.Boolean,
		runPending: Schema.Boolean,
		runPaths: Schema.Record(Schema.String, Schema.Boolean),
		narrowHistory: Schema.Boolean,
		empty: Schema.String,
	}),
	model: Schema.Null,
	message: Message,
	events: Event,
	restore: false,
	queries: { role: { query: ReadRole, args: () => ({ visit: 0 }), restore: false } },
})
	.make({
		init: () => null,
		update: ($, event) =>
			event._tag === "RetryAccess" ? $.run(RetryRole.make({ visit: 0 })) : $.emit(event),
		view: (h) => {
			const {
				automation,
				from,
				start,
				replayAgent,
				filter,
				zone,
				rows,
				pages,
				requested,
				controlsBlocked,
				archived,
				runPending,
				runPaths,
				narrowHistory,
				empty,
			} = h.props
			const links = automationLinks(automation, from)
			const canRerun = !archived && mayWrite(h.queries.role)

			type RunRow = AutomationRunRow
			const triggerLabel = (run: RunRow) =>
				run.trigger.type === "schedule"
					? `Scheduled for ${firingLabel(run.trigger.scheduled_at, zone)}`
					: runSourceLabel(run.trigger.type, run.incoming)
			const resultBadge = (run: RunRow) => {
				const latest =
					requested?.run === run.run &&
					requested.session_id === run.session_id &&
					(requested.first_turn?.event_seq ?? 0) > (run.first_turn?.event_seq ?? 0)
						? requested
						: run
				const [label, tone] = runResult(latest)
				return Chip(h, label, tone)
			}
			const pageForRun = (run: number) =>
				pages.find(({ rows }) => rows.some((row) => row.run === run))?.cursor ?? undefined
			const runDetails = (row: RunRow) => {
				const { id, run, session_id, status, steps, result } = row
				const bypass = status === "skipped" ? replayAgent : undefined
				const rerun = bypass === undefined ? "Rerun" : "Run anyway"
				const href =
					session_id === null ? null : links.session(session_id, run, filter, pageForRun(run))
				const failure = runFailure(row)
				const detail =
					result ?? failure ?? (status === "skipped" ? skipReason(steps?.at(-1)) : undefined)
				return h.div.attrs(sx(styles.row)).children(
					href === null
						? detail === undefined
							? null
							: h.span
									.attrs(sx(ui.muted, result === undefined ? null : styles.runResultPreview))
									.children(detail)
						: routeLink(h, href, Event.Link({ href }))
								.attrs(sx(ui.link))
								.attr("aria-label", `Open session for run #${run}`)
								.children("Open session"),
					href === null || failure === null ? null : h.span.attrs(sx(ui.muted)).children(failure),
					!canRerun || runIsInProgress(status) || status === "waiting"
						? null
						: rerunButton(h, {
								run,
								label: rerun,
								disabled: controlsBlocked || runPending,
								send: Event.Rerun({ runId: id, start: bypass ?? start }),
							}),
				)
			}
			const waitingControls = ({ id, run, wait, branch_waits, status }: RunRow) => {
				const decide = (resolution: typeof WaitResolution.Type, label: string) =>
					!mayWrite(h.queries.role)
						? null
						: Button(h, { size: "sm", variant: "outline" })
								.attr("aria-label", `${label}${resolution === "cancelled" ? "" : " run"} #${run}`)
								.disabled(controlsBlocked)
								.on(
									"click",
									Event.ResolveWait({
										run,
										runId: id,
										node: wait?.node ?? null,
										resolution,
										...(wait?.visit === undefined ? {} : { visit: wait.visit }),
									}),
								)
								.children(label)
				if (branch_waits !== undefined) {
					const count = branch_waits.length
					const href = links.run(run, filter, pageForRun(run))
					return routeLink(h, href, Event.Link({ href }))
						.attrs(sx(ui.underlined))
						.children(count === 1 ? "Waiting in a branch" : `Waiting in ${count} branches`)
				}
				if (wait === undefined) {
					return runIsInProgress(status) ? decide("cancelled", "Cancel run") : null
				}
				const missing = missingValues(wait)
				return h.div
					.attrs(sx(styles.stack))
					.children(
						h.span.children(wait.message ?? `Waiting until ${firingLabel(wait.expires_at, zone)}`),
						missing === null ? null : h.span.children(missing),
						h.div
							.attrs(sx(styles.row))
							.children(
								wait.kind === "approval"
									? [decide("approved", "Approve"), decide("declined", "Decline")]
									: null,
								decide("cancelled", "Cancel run"),
							),
					)
			}
			const pathPanel = ({ id, run, steps }: RunRow) =>
				steps === undefined || steps.length === 0
					? null
					: h.section.attrs({ id: pathId(run), "aria-label": `Path for run #${run}` }).children(
							RunPath(h, {
								props: {
									automation,
									run: id,
									runHref: links.run(run, filter, pageForRun(run)),
									steps,
								},
								onEmit: { Open: ({ href }) => Event.Link({ href }) },
								fallback: (result) => loadingPart(h, result, "run path"),
							}),
						)
			const pathDetail = (item: RunRow) => {
				const { id, run, steps } = item
				if (steps === undefined || steps.length === 0) {
					return null
				}
				const open = runPaths[id]
				return h.details
					.attrs({ open: open === true ? "" : undefined })
					.on("toggle", ({ open }) => Event.TogglePath({ id, open }))
					.children(
						h.summary
							.attrs({ "aria-controls": open === undefined ? undefined : pathId(run) })
							.children("Show path"),
						narrowHistory && open !== undefined ? pathPanel(item) : null,
					)
			}
			const runLink = (run: number, label: string) => {
				const href = links.run(run, filter, pageForRun(run))
				const anchor = automationRunHistoryAnchor(run)
				return routeLink(h, href, Event.Link({ href }))
					.attrs({ id: anchor, ...sx(ui.link) })
					.onMount(FocusFragmentTarget({ anchor }))
					.children(label)
			}
			const when = ({ created_at }: RunRow) =>
				h.time.attrs({ datetime: created_at, ...sx(styles.runTime) }).children(timeAgo(created_at))
			const history = narrowHistory
				? h.ul.attrs({ role: "list", ...sx(styles.runCards) }).children(
						rows.map((item) =>
							h.li
								.key(String(item.run))
								.attrs(sx(styles.runCard))
								.children(
									h.div
										.attrs(sx(styles.row, styles.runCardHeader))
										.children(runLink(item.run, `Run #${item.run}`), resultBadge(item)),
									h.p.attrs(sx(ui.hint)).children(triggerLabel(item), " · ", when(item)),
									h.div.attrs(sx(ui.body)).children(runDetails(item)),
									waitingControls(item),
									pathDetail(item),
								),
						),
					)
				: DataTable(h, {
						rows,
						rowKey: ({ run }) => String(run),
						rowDetail: (item) => {
							const open = runPaths[item.id]
							const content = open === undefined ? null : pathPanel(item)
							return content === null ? undefined : { content, hidden: !open }
						},
						empty,
						columns: [
							{ key: "run", heading: "Run", cell: ({ run }) => runLink(run, `#${run}`) },
							{ key: "trigger", heading: "Trigger", cell: triggerLabel },
							{ key: "status", heading: "Result", cell: resultBadge },
							{ key: "details", heading: "Details", cell: runDetails },
							{
								key: "waiting",
								heading: "Waiting step",
								style: styles.runDetails,
								cell: (row) => waitingControls(row) ?? "—",
							},
							{
								key: "path",
								heading: "Path",
								style: styles.runDetails,
								cell: (row) => pathDetail(row) ?? "—",
							},
							{ key: "when", heading: "When", style: ui.muted, cell: when },
						],
					})
			const failure = accessFailure(h, h.queries.role, Message.RetryAccess())
			return failure === null ? history : h.div.attrs(sx(styles.stack)).children(failure, history)
		},
	})
	.pipe(Component.provide([ReadRole.layer, RetryRole.layer]))
