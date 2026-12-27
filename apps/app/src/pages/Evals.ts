import { AgentNames } from "../effect-ui/AgentNames.ts"
import { Chip, DataTable, Description, DescriptionList, PageHeader } from "@checkfu/ui/collection"
import { Button, Callout } from "@checkfu/ui/controls"
import { shortId, timeAgo } from "@checkfu/ui/format"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import * as stylex from "@stylexjs/stylex"
import { Component, Head, UiSchema } from "effect/ui"
import type { Html } from "effect/ui/html"
import { Html as HtmlComponent } from "effect/ui/html"
import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { runCost, seconds } from "../session-usage-format.ts"
import { actionLink, routeLink } from "../effect-ui/Collection.ts"
import {
	CompareEvalRuns,
	ListEvalRuns,
	ListEvalSets,
	ReadEvalRun,
	ReadEvalSet,
	RefreshEvals,
} from "../effect-ui/EvalReads.ts"
import type {
	EvalCaseResult,
	EvalComparison,
	EvalRun,
	EvalRunRow,
	EvalSet,
	EvalSetRow,
	EvalSummary,
} from "../effect-ui/EvalReads.ts"
import { focusWhenLost } from "../effect-ui/FocusOnMount.ts"
import { hrefWith, Navigate } from "../effect-ui/Navigation.ts"
import { errorOf, listOf, valueOf } from "../effect-ui/query-result.ts"
import { signInSearch } from "../return-to.ts"

const EvalRunStart = Component.lazy("EvalRunStart", () =>
	import("./EvalRunStart.ts").then(({ EvalRunStart }) => EvalRunStart),
)

const RunTrigger = HtmlComponent.ref("Evals.runTrigger", "button")

const styles = stylex.create({
	stack: { display: "grid", gap: space.lg },
	row: { display: "flex", alignItems: "center", flexWrap: "wrap", gap: space.sm },
	reply: { whiteSpace: "normal", overflowWrap: "anywhere" },
})

/** Which of the three eval screens to draw. */
const EvalsProps = UiSchema.TaggedEnum({
	Sets: {},
	Set: { id: Schema.String },
	Run: { id: Schema.String, run: Schema.String, with: Schema.NullOr(Schema.String) },
})

const Message = UiSchema.TaggedEnum({
	Navigate: { href: Schema.String },
	Refresh: {},
	MoreSets: {},
	MoreRuns: {},
	OpenedRun: {},
	ClosedRun: {},
	StartedRun: { run: Schema.String },
	SignedOut: {},
})
type Message = typeof Message.Type

/** A set can hold 1 MiB of text, so the page shows the start of each. */
const excerpt = (text: string) => (text.length > 500 ? `${text.slice(0, 500)}…` : text)

const setPath = (id: string) => `/evals/${id}`
const runPath = (id: string, run: string, other?: string) =>
	other === undefined
		? `${setPath(id)}/runs/${run}`
		: hrefWith(`${setPath(id)}/runs/${run}`, { with: other })

const cost = (summary: EvalSummary) => runCost(summary.cost_micro_usd, summary.unpriced_requests)
const passed = (summary: EvalSummary) => `${summary.passed} of ${summary.cases}`
const rate = (summary: EvalSummary) =>
	summary.pass_rate === null ? "—" : `${Math.round(summary.pass_rate * 100)}%`
type RunIdentity = Pick<EvalRunRow, "id" | "agent_id" | "agent_version" | "system">

export const runLabels = (
	rows: ReadonlyArray<RunIdentity>,
	names: Readonly<Record<string, string>>,
) => {
	const labels = new Map<string, string>()
	for (const row of rows) {
		const agent = names[row.agent_id] ?? shortId(row.agent_id)
		labels.set(
			row.id,
			`${agent} v${row.agent_version}${row.system === null ? "" : " with trial instructions"}`,
		)
	}
	const counts = new Map<string, number>()
	for (const label of labels.values()) {
		counts.set(label, (counts.get(label) ?? 0) + 1)
	}
	return (id: string) => {
		const label = labels.get(id)
		if (label === undefined) {
			return shortId(id)
		}
		return counts.get(label) === 1 ? label : `${label} · ${shortId(id)}`
	}
}

const verdict = <M>(h: Html.H<M>, value: boolean | null, waiting: boolean) =>
	value === null
		? waiting
			? Chip(h, "Waiting", "gray")
			: Chip(h, "Running", "blue", true)
		: value
			? Chip(h, "Passed", "green")
			: Chip(h, "Failed", "red")

/** A null comparison verdict can mean an unfinished case or one absent from this set version. */
const comparedVerdict = <M>(
	h: Html.H<M>,
	value: boolean | null,
	run: EvalRun | undefined,
	caseId: string,
) => {
	if (value !== null) {
		return verdict(h, value, false)
	}
	if (run === undefined) {
		return "—"
	}
	const result = run.results.find((row) => row.case_id === caseId)
	return result === undefined
		? h.span.attrs(sx(ui.muted)).children("Not in this run")
		: verdict(h, value, result.waiting_reason !== undefined)
}

const why = (result: EvalCaseResult) =>
	result.grades
		.filter((grade) => !grade.passed)
		.map((grade) => grade.reason ?? `${grade.type} did not pass.`)
		.join(" ")

/** The sentence that says which run of two did better, and what each cost. */
export const comparisonHeadline = (
	comparison: EvalComparison,
	label: (id: string) => string,
): string => {
	const { base, other } = comparison
	const costs = `${label(base.eval_run_id)} cost ${cost(base.summary)}. ${label(other.eval_run_id)} cost ${cost(other.summary)}.`
	const shared = comparison.cases.filter(
		(row) => row.base_passed !== null && row.other_passed !== null,
	)
	const cases = shared.length === comparison.cases.length ? "cases" : "shared cases"
	const basePassed = shared.filter((row) => row.base_passed).length
	const otherPassed = shared.filter((row) => row.other_passed).length
	switch (comparison.better) {
		case "undecided":
			return `A run is still going, so neither has done better yet. ${costs}`
		case "tie":
			return shared.length === 0
				? `The two runs have no case in common. ${costs}`
				: `Both passed ${basePassed} of ${shared.length} ${cases}. ${costs}`
		case "base":
		case "other": {
			const [winner, won, lost] =
				comparison.better === "base"
					? [base, basePassed, otherPassed]
					: [other, otherPassed, basePassed]
			return `${label(winner.eval_run_id)} did better: it passed ${won} of ${shared.length} ${cases}, against ${lost}. ${costs}`
		}
	}
}

const summaryFacts = <M>(h: Html.H<M>, summary: EvalSummary) =>
	DescriptionList(h, [
		...Description(h, "Passed", [passed(summary)]),
		...Description(h, "Pass rate", [rate(summary)]),
		...Description(h, "Cost", [cost(summary)]),
		...Description(h, "Tokens", [`${summary.input_tokens} in, ${summary.output_tokens} out`]),
		...Description(h, "Latency", [
			`${seconds(summary.p50_latency_ms)} median, ${seconds(summary.p90_latency_ms)} p90`,
		]),
	])

export const Evals = HtmlComponent.component({
	name: "Evals",
	props: EvalsProps,
	/** Whether the form that starts a run is open. */
	model: Schema.Boolean,
	message: Message,
	queries: {
		names: {
			query: AgentNames,
			args: ({ queries }) => {
				const ids = new Set(valueOf(queries.runs)?.items.map((row) => row.agent_id))
				for (const run of [valueOf(queries.run), valueOf(queries.other)]) {
					if (run !== undefined) {
						ids.add(run.agent_id)
					}
				}
				return ids.size === 0 ? undefined : { ids: [...ids] }
			},
		},
		sets: {
			query: ListEvalSets,
			args: ({ props }) => (props._tag === "Sets" ? {} : undefined),
			dropPrevious: true,
		},
		set: {
			query: ReadEvalSet,
			args: ({ props }) => (props._tag === "Sets" ? undefined : { id: props.id }),
			dropPrevious: true,
		},
		runs: {
			query: ListEvalRuns,
			args: ({ props }) => (props._tag === "Sets" ? undefined : { id: props.id }),
			dropPrevious: true,
		},
		run: {
			query: ReadEvalRun,
			args: ({ props }) => (props._tag === "Run" ? { id: props.run } : undefined),
			dropPrevious: true,
		},
		other: {
			query: ReadEvalRun,
			args: ({ props }) =>
				props._tag === "Run" && props.with !== null ? { id: props.with } : undefined,
			dropPrevious: true,
		},
		comparison: {
			query: CompareEvalRuns,
			args: ({ props }) =>
				props._tag === "Run" && props.with !== null
					? { id: props.run, with: props.with }
					: undefined,
			dropPrevious: true,
		},
	},
	restore: false,
})
	.make({
		head: () => [Head.title("Evals · Checkfu")],
		init: () => false,
		update: {
			Navigate: ($, { href }) => $.run(Navigate.make({ href })),
			Refresh: ($) => $.run(RefreshEvals.make({})),
			MoreSets: ($) => $.loadMore("sets"),
			MoreRuns: ($) => $.loadMore("runs"),
			OpenedRun: ($) => $.set(true),
			ClosedRun: ($) => $.set(false).run(focusWhenLost(RunTrigger)),
			StartedRun: ($, { run }) =>
				$.props._tag === "Sets"
					? $.model
					: $.set(false).run(Navigate.make({ href: runPath($.props.id, run) })),
			SignedOut: ($) =>
				$.props._tag === "Sets"
					? $.model
					: $.run(
							Navigate.make({
								href: hrefWith("/sign-in", signInSearch(setPath($.props.id))),
								replace: true,
							}),
						),
		},
		view: (h, starting) => {
			const props = h.props
			const link = (href: string) => Message.Navigate({ href })
			const refresh = Button(h, { variant: "outline" })
				.on("click", Message.Refresh())
				.children("Refresh")
			if (props._tag === "Sets") {
				const sets = listOf(h.queries.sets, ({ items }) => items)
				const error = errorOf(h.queries.sets)
				return h.div.attrs(sx(styles.stack)).children(
					PageHeader(h, {
						title: "Evals",
						description:
							"Sets of cases run against an agent version, graded, and compared run against run.",
						focus: true,
						actions: [refresh],
					}),
					error === undefined ? null : Callout(h, "error", [error.message]),
					sets === undefined
						? error === undefined
							? h.p.attr("role", "status").children("Loading eval sets…")
							: null
						: DataTable<Message, EvalSetRow>(h, {
								label: "Eval sets",
								stackOnSmall: true,
								rows: sets.items,
								rowKey: ({ id }) => id,
								empty:
									"No eval sets yet. Create one with checkfu eval-sets create, the API or MCP.",
								columns: [
									{
										key: "name",
										heading: "Name",
										cell: (row) =>
											routeLink(h, setPath(row.id), link(setPath(row.id)))
												.attrs(sx(ui.underlined, ui.medium, ui.cellText))
												.children(row.name),
									},
									{ key: "cases", heading: "Cases", cell: (row) => String(row.case_count) },
									{ key: "version", heading: "Version", cell: (row) => `v${row.version}` },
									{
										key: "updated",
										heading: "Updated",
										style: ui.muted,
										cell: (row) => timeAgo(row.updated_at),
									},
								],
							}),
					sets === undefined || sets.more._tag === "End"
						? null
						: Button(h, { variant: "outline" })
								.disabled(sets.more._tag === "Loading")
								.on("click", Message.MoreSets())
								.children("Load more"),
				)
			}
			const set = valueOf(h.queries.set)
			const runs = listOf(h.queries.runs, ({ items }) => items)
			const moreRuns =
				runs === undefined || runs.more._tag === "End"
					? null
					: Button(h, { variant: "outline" })
							.disabled(runs.more._tag === "Loading")
							.on("click", Message.MoreRuns())
							.children(props._tag === "Run" ? "Load more runs" : "Load more")
			const run = valueOf(h.queries.run)
			const rows = [...(runs?.items ?? [])]
			for (const detail of [run, valueOf(h.queries.other)]) {
				if (detail !== undefined) {
					rows.push(detail)
				}
			}
			const label = runLabels(rows, valueOf(h.queries.names) ?? {})
			const setError = errorOf(h.queries.set) ?? errorOf(h.queries.runs)
			const breadcrumb = [
				routeLink(h, "/evals", link("/evals")).attrs(sx(ui.underlined)).children("Evals"),
			]
			if (props._tag === "Set") {
				const [latest, previous] = runs?.items ?? []
				return h.div.attrs(sx(styles.stack)).children(
					PageHeader(h, {
						title: set?.name ?? "Eval set",
						id: props.id,
						breadcrumb,
						focus: true,
						actions: [
							Button(h)
								.ref(RunTrigger)
								.disabled(set === undefined || runs === undefined || starting)
								.on("click", Message.OpenedRun())
								.children("Run"),
							latest === undefined || previous === undefined
								? null
								: actionLink(
										h,
										runPath(props.id, latest.id, previous.id),
										link(runPath(props.id, latest.id, previous.id)),
										"outline",
									).children("Compare the latest two runs"),
							refresh,
						],
					}),
					setError === undefined ? null : Callout(h, "error", [setError.message]),
					set === undefined || !starting
						? null
						: EvalRunStart(h, {
								key: props.id,
								props: {
									set: props.id,
									setVersion: set.version,
									cases: set.cases.length,
									rubrics: set.graders.filter(({ type }) => type === "rubric").length,
									agent: latest?.agent_id ?? "",
								},
								onEmit: {
									Started: Message.StartedRun,
									Closed: () => Message.ClosedRun(),
									SignedOut: () => Message.SignedOut(),
								},
								fallback: (result) =>
									AsyncResult.isFailure(result)
										? Callout(h, "error", [
												"Could not load the run form. Reload the page and try again.",
											])
										: h.p.attr("role", "status").children("Loading the run form…"),
							}),
					set === undefined
						? null
						: DescriptionList(h, [
								...Description(h, "Version", [`v${set.version}`]),
								...Description(h, "Cases", [String(set.cases.length)]),
								...Description(h, "Graders", [
									set.graders.length === 0
										? "None"
										: set.graders
												.map((grader) =>
													grader.rubric === undefined ? grader.type : `rubric: ${grader.rubric}`,
												)
												.join(", "),
								]),
							]),
					h.h2.attrs(sx(ui.medium)).children("Runs"),
					runs === undefined
						? setError === undefined
							? h.p.attr("role", "status").children("Loading runs…")
							: null
						: DataTable<Message, EvalRunRow>(h, {
								label: "Runs",
								stackOnSmall: true,
								rows: runs.items,
								rowKey: ({ id }) => id,
								empty: "This set has not been run yet.",
								columns: [
									{
										key: "agent",
										heading: "Agent",
										cell: (row) =>
											routeLink(h, runPath(props.id, row.id), link(runPath(props.id, row.id)))
												.attrs(sx(ui.underlined, ui.medium, ui.cellText))
												.children(label(row.id)),
									},
									{
										key: "version",
										heading: "Set version",
										cell: (row) => `v${row.eval_set_version}`,
									},
									{
										key: "status",
										heading: "Status",
										cell: (row) =>
											row.status === "running"
												? Chip(h, "Running", "blue", true)
												: Chip(h, "Completed", "green"),
									},
									{
										key: "passed",
										heading: "Passed",
										cell: (row) => (row.summary === null ? "—" : passed(row.summary)),
									},
									{
										key: "cost",
										heading: "Cost",
										cell: (row) => (row.summary === null ? "—" : cost(row.summary)),
									},
									{
										key: "started",
										heading: "Started",
										style: ui.muted,
										cell: (row) => timeAgo(row.created_at),
									},
								],
							}),
					moreRuns,
					set === undefined
						? null
						: h.section.attrs({ "aria-label": "Cases", ...sx(styles.stack) }).children(
								h.h2.attrs(sx(ui.medium)).children("Cases"),
								DataTable<Message, EvalSet["cases"][number]>(h, {
									label: "Cases",
									stackOnSmall: true,
									rows: set.cases,
									rowKey: ({ id }) => id,
									empty: "This set has no cases.",
									columns: [
										{ key: "case", heading: "Case", cell: (row) => row.id },
										{
											key: "input",
											heading: "Input",
											namedWhenStacked: true,
											style: styles.reply,
											cell: (row) => excerpt(row.input),
										},
										{
											key: "expected",
											heading: "Expected",
											namedWhenStacked: true,
											style: styles.reply,
											cell: (row) => (row.expected === undefined ? "—" : excerpt(row.expected)),
										},
									],
								}),
							),
				)
			}

			const comparison = valueOf(h.queries.comparison)
			const other = valueOf(h.queries.other)
			const error =
				errorOf(h.queries.run) ??
				errorOf(h.queries.comparison) ??
				errorOf(h.queries.other) ??
				setError
			const others = (runs?.items ?? []).filter((row) => row.id !== props.run)
			return h.div.attrs(sx(styles.stack)).children(
				PageHeader(h, {
					title: run === undefined ? "Eval run" : `${set?.name ?? "Eval run"} · ${label(run.id)}`,
					id: props.run,
					breadcrumb: [
						...breadcrumb,
						routeLink(h, setPath(props.id), link(setPath(props.id)))
							.attrs(sx(ui.underlined))
							.children(set?.name ?? "Eval set"),
					],
					focus: true,
					actions: [refresh],
				}),
				error === undefined ? null : Callout(h, "error", [error.message]),
				run === undefined
					? error === undefined
						? h.p.attr("role", "status").children("Loading the run…")
						: null
					: h.div
							.attrs(sx(styles.stack))
							.children(
								h.div
									.attrs(sx(styles.row))
									.children(
										run.status === "running"
											? Chip(h, "Running", "blue", true)
											: Chip(h, "Completed", "green"),
										h.span.attrs(sx(ui.muted)).children(`Started ${timeAgo(run.created_at)}`),
									),
								summaryFacts(h, run.summary),
							),
				others.length === 0 && moreRuns === null && props.with === null
					? null
					: h.nav.attrs({ ...sx(styles.row), "aria-label": "Compare with another run" }).children(
							others.length === 0 ? null : h.span.attrs(sx(ui.muted)).children("Compare with"),
							...others.map((row) => {
								const href = runPath(props.id, props.run, row.id)
								return actionLink(
									h,
									href,
									link(href),
									row.id === props.with ? "default" : "outline",
								)
									.attr("aria-current", row.id === props.with ? "page" : undefined)
									.children(label(row.id))
							}),
							moreRuns,
							props.with === null
								? null
								: actionLink(
										h,
										runPath(props.id, props.run),
										link(runPath(props.id, props.run)),
										"outline",
									).children("Stop comparing"),
						),
				comparison === undefined
					? null
					: h.section.attrs({ "aria-label": "Side by side", ...sx(styles.stack) }).children(
							h.p
								.attrs({ role: "status", ...sx(ui.medium) })
								.children(comparisonHeadline(comparison, label)),
							DataTable<Message, EvalComparison["cases"][number]>(h, {
								label: "Cases side by side",
								stackOnSmall: true,
								rows: comparison.cases,
								rowKey: ({ case_id }) => case_id,
								empty: "Neither run has a case.",
								columns: [
									{ key: "case", heading: "Case", cell: (row) => row.case_id },
									{
										key: "base",
										heading: label(comparison.base.eval_run_id),
										namedWhenStacked: true,
										cell: (row) => comparedVerdict(h, row.base_passed, run, row.case_id),
									},
									{
										key: "other",
										heading: label(comparison.other.eval_run_id),
										namedWhenStacked: true,
										cell: (row) => comparedVerdict(h, row.other_passed, other, row.case_id),
									},
								],
							}),
						),
				run === undefined
					? null
					: DataTable<Message, EvalRun["results"][number]>(h, {
							label: "Cases",
							stackOnSmall: true,
							rows: run.results,
							rowKey: ({ case_id }) => case_id,
							empty: "This run has no cases.",
							columns: [
								{ key: "case", heading: "Case", cell: (row) => row.case_id },
								{
									key: "result",
									heading: "Result",
									cell: (row) => verdict(h, row.passed, row.waiting_reason !== undefined),
								},
								{
									key: "reply",
									heading: "Reply",
									style: styles.reply,
									cell: (row) =>
										h.div.children(
											h.p.children(row.text ?? "—"),
											row.passed === false || row.waiting_reason !== undefined
												? h.p.attrs(sx(ui.hint)).children(row.waiting_reason ?? why(row))
												: null,
										),
								},
								{ key: "latency", heading: "Latency", cell: (row) => seconds(row.latency_ms) },
								{
									key: "cost",
									heading: "Cost",
									cell: (row) =>
										row.cost_micro_usd === null
											? "—"
											: runCost(row.cost_micro_usd, row.unpriced_requests),
								},
								{
									key: "session",
									heading: "Session",
									cell: (row) =>
										row.session_id === null
											? "—"
											: routeLink(
													h,
													`/sessions/${row.session_id}`,
													link(`/sessions/${row.session_id}`),
												)
													.attrs(sx(ui.underlined))
													.children("Open"),
								},
							],
						}),
			)
		},
	})
	.pipe(
		Component.provide([
			AgentNames.layer,
			ListEvalSets.layer,
			ReadEvalSet.layer,
			ListEvalRuns.layer,
			ReadEvalRun.layer,
			CompareEvalRuns.layer,
			RefreshEvals.layer,
		]),
	)
