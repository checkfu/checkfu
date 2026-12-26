import { automationRunsRetrieve } from "@checkfu/sdk/fetch"
import type { AutomationActionAttempt, AutomationRunStep } from "@checkfu/sdk/Schemas"
import { AutomationRunStep as WorkflowStepSchema } from "@checkfu/sdk/Schemas"
import { Callout } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, radius, space } from "@checkfu/ui/tokens.stylex"
import { Effect, Schema } from "effect"
import { Component, Mount, Query, UiSchema } from "effect/ui"
import type { View } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { automationRunStepAnchor, childRunPath } from "../automation-run-path.ts"
import { readAutomationScope, scopedAutomationClient } from "../automation-write-scope.ts"
import { AutomationStoredOutputsChanged } from "../effect-ui/AutomationCache.ts"
import { CollectionError, collectionError, routeLink } from "../effect-ui/Collection.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { withAnchor } from "../effect-ui/Navigation.ts"
import { FocusFragmentTarget } from "../effect-ui/FocusOnMount.ts"
import { sessionPath } from "../session-navigation.ts"

const AutomationRunStoredOutput = Component.lazy("AutomationRunStoredOutput", () =>
	import("./AutomationRunStoredOutput.ts").then((module) => module.AutomationRunStoredOutput),
)

const branchChoice = { run: Schema.String, branchId: Schema.String }
const BranchMessage = UiSchema.TaggedEnum({ Open: { open: Schema.Boolean } })
const OpenLinkedBranch = Mount.make(
	"AutomationWorkflowTrace.OpenLinkedBranch",
	{ args: { branchPath: Schema.String, pathname: Schema.String } },
	(element: HTMLElement, { branchPath, pathname }) =>
		Effect.sync(() => {
			const location = element.ownerDocument.defaultView?.location
			return location?.pathname === pathname && location.hash.startsWith(`#${branchPath}-`)
				? BranchMessage.Open({ open: true })
				: Component.noop
		}),
)

class ReadBranchTrace extends Query.Service<ReadBranchTrace>()(
	"dashboard/ReadAutomationBranchTrace",
	{
		args: branchChoice,
		success: Schema.Array(WorkflowStepSchema),
		tags: [AutomationStoredOutputsChanged],
		error: CollectionError,
		staleTime: 0,
	},
) {
	static readonly layer = this.toLayer(({ run, branchId }) =>
		Effect.tryPromise({
			try: async (signal) => {
				const scope = await readAutomationScope(signal)
				const trace = await scopedAutomationClient(scope)(automationRunsRetrieve, {
					path: { automation_run_id: run },
					query: { branch_id: branchId },
					signal,
				})
				return trace.branch_steps?.steps ?? []
			},
			catch: collectionError,
		}),
	)
}

const InlineBranchTrace = Html.component({
	name: "InlineBranchTrace",
	props: Schema.Struct({
		...branchChoice,
		branchPath: Schema.String,
		name: Schema.String,
		from: Schema.String,
	}),
	model: Schema.Boolean,
	message: BranchMessage,
	restore: false,
	queries: {
		steps: {
			query: ReadBranchTrace,
			args: ({ props: { run, branchId }, model }) => (model ? { run, branchId } : undefined),
			dropPrevious: true,
		},
	},
})
	.make({
		init: () => false,
		update: { Open: (_, { open }) => open },
		view: (h, open) => {
			const steps = valueOf(h.queries.steps)
			const error = errorOf(h.queries.steps)
			const { run, branchId, branchPath, from, name } = h.props
			return h.details
				.attr("open", open ? "" : undefined)
				.onMount(OpenLinkedBranch({ branchPath, pathname: from.split("?", 1)[0] ?? from }))
				.on("toggle", ({ open }) => BranchMessage.Open({ open }))
				.children(
					h.summary.children(`Steps in ${name}`),
					!open
						? null
						: error !== undefined
							? Callout(h, "error", [error.message])
							: steps === undefined
								? h.p.attr("role", "status").children("Loading branch steps…")
								: steps.length === 0
									? h.p.children("No steps recorded yet.")
									: automationTrace(h, steps, { from, run, branchId, branchPath }),
				)
		},
	})
	.pipe(Component.provide(ReadBranchTrace.layer))

const styles = stylex.create({
	stack: { display: "flex", flexDirection: "column", gap: space.md },
	row: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: space.sm },
	node: {
		display: "flex",
		flexDirection: "column",
		gap: space.sm,
		borderInlineStartWidth: 2,
		borderInlineStartStyle: "solid",
		borderInlineStartColor: color.border,
		paddingInlineStart: space.lg,
		scrollMarginBlock: space.lg,
	},
	bar: { width: "8rem", height: "0.6rem", borderRadius: radius.lg },
})
const percent = new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 1 })
const WorkflowTraceStep = Html.ref("AutomationWorkflowTrace.step", "li")
export const focusWorkflowTraceStep = (step: string) =>
	HtmlCommand.focus(WorkflowTraceStep.at(step), () => Component.noop)

const retryTrace = <M>(
	h: Html.H<M>,
	attempts: ReadonlyArray<AutomationActionAttempt> | undefined,
) =>
	attempts === undefined
		? null
		: h.details.children(
				h.summary.children("Attempts"),
				h.ol.children(
					attempts.map(({ attempt, error_type, http_status, item_index }) =>
						h.li
							.key(`${item_index ?? "step"}/${attempt}`)
							.children(
								item_index === undefined ? null : `Item ${item_index + 1} · `,
								`Attempt ${attempt} · ${http_status === undefined ? (error_type ?? "Succeeded") : `HTTP ${http_status}`}`,
							),
					),
				),
			)

export function automationTrace<M>(
	h: Html.H<M>,
	steps: ReadonlyArray<AutomationRunStep>,
	navigation?: {
		readonly from: string
		readonly run?: string
		readonly branchId?: string
		readonly branchPath?: string
		readonly open?: (href: string) => M
	},
): View.Input<M> {
	const anchorFor = (index: number) =>
		navigation?.branchPath === undefined
			? automationRunStepAnchor(index)
			: `${navigation.branchPath}-${automationRunStepAnchor(index)}`
	const openLink = (href: string, label: string) =>
		(navigation?.open === undefined
			? h.a.attr("href", href)
			: routeLink(h, href, navigation.open(href))
		)
			.attrs(sx(ui.underlined))
			.children(label)
	const openSession = (id: string, index: number) => {
		const from =
			navigation === undefined ? undefined : withAnchor(navigation.from, anchorFor(index))
		return openLink(sessionPath(id, { from }), "Open session")
	}
	const openChildRun = (step: AutomationRunStep) => {
		const href = childRunPath(step.child_run_id)
		return href === undefined ? null : openLink(href, "Open child run")
	}
	const pathname = navigation?.from.split("?", 1)[0]
	return h.ol.attrs(sx(styles.stack)).children(
		steps.map((step, index) =>
			h.li
				.key(`${step.node}-${index}`)
				.ref(
					WorkflowTraceStep.at(
						navigation?.branchId === undefined ? String(index) : anchorFor(index),
					),
				)
				.attrs({
					...sx(styles.node),
					id: navigation === undefined ? undefined : anchorFor(index),
					tabindex: navigation === undefined ? undefined : "-1",
				})
				.onMount(
					FocusFragmentTarget(pathname === undefined ? {} : { anchor: anchorFor(index), pathname }),
				)
				.children(
					h.span.children(
						h.strong.children(step.node),
						` · ${step.exit ?? step.type}${step.visit === undefined ? "" : ` · Visit ${step.visit}`}`,
					),
					openChildRun(step),
					step.repeat === undefined
						? null
						: h.small
								.attrs(sx(ui.muted))
								.children(
									step.repeat.exhausted ? "Repeat limit reached" : `Repeat ${step.repeat.attempt}`,
								),
					step.agent === undefined
						? null
						: h.a
								.attr(
									"href",
									`/agents/${encodeURIComponent(step.agent.id)}?version=${step.agent.version}`,
								)
								.attrs(sx(ui.underlined))
								.children(`Agent version ${step.agent.version}`),
					step.session_id === undefined ? null : openSession(step.session_id, index),
					step.error === undefined ? null : h.span.children(step.error.message),
					step.stored_output === undefined || navigation?.run === undefined
						? null
						: AutomationRunStoredOutput(h, {
								props: {
									run: navigation.run,
									position: index + 1,
									reference: step.stored_output,
									...(navigation.branchId === undefined ? {} : { branchId: navigation.branchId }),
								},
							}),
					retryTrace(h, step.attempts),
					step.branch_exits === undefined
						? null
						: h.details.children(
								h.summary.children("Branch outcomes"),
								h.ul.children(
									Object.entries(step.branch_exits).map(([branch, exit]) =>
										h.li
											.key(branch)
											.children(
												`${branch} · ${exit}${step.reused_branches?.includes(branch) === true ? " (reused)" : ""}`,
											),
									),
								),
							),
					...Object.entries(step.branch_runs ?? {}).map(([name, branchId]) =>
						navigation?.run === undefined
							? null
							: InlineBranchTrace(h, {
									key: branchId,
									props: {
										run: navigation.run,
										branchId,
										branchPath:
											navigation.branchPath === undefined
												? branchId
												: `${navigation.branchPath}-${branchId}`,
										name,
										from: navigation.from,
									},
								}),
					),
					step.item_exits === undefined || step.item_exits.length === 0
						? null
						: h.details.children(
								h.summary.children("Item outcomes"),
								h.ol.children(step.item_exits.map((exit) => h.li.children(exit))),
							),
					step.script_calls === undefined
						? null
						: h.details.children(
								h.summary.children("Script calls"),
								h.ol.children(
									step.script_calls.map(
										({ tool, call, item_index, duration_ms, error_type, attempts }) =>
											h.li
												.key(`${item_index ?? "step"}/${call}`)
												.children(
													item_index === undefined ? null : `Item ${item_index + 1} · `,
													h.code.children(tool),
													` · ${error_type ?? "Succeeded"} · ${duration_ms} ms`,
													retryTrace(h, attempts),
												),
									),
								),
							),
					...(step.criteria ?? []).map(({ attempt, checks, artifact }) =>
						h.div
							.key(String(attempt))
							.children(
								h.strong.children(`Attempt ${attempt}`),
								artifact === undefined
									? null
									: h.small
											.attrs(sx(ui.muted))
											.children(
												`${artifact.artifact_id} · ${artifact.path} · Version ${artifact.version}`,
											),
								h.ul.children(
									Object.entries(checks).map(([name, check]) =>
										h.li
											.key(name)
											.children(
												`${name} · ${check.answer} · ${percent.format(check.probability)} yes`,
											),
									),
								),
							),
					),
					step.guard === undefined
						? null
						: h.span.children(
								`Guard: ${step.guard.answer}${step.guard.approval === undefined ? "" : ` · ${step.guard.approval}`}`,
							),
					...Object.entries(step.probabilities ?? step.guard?.probabilities ?? {}).map(
						([option, confidence]) =>
							h.div
								.key(option)
								.attrs(sx(styles.row))
								.children(
									h.progress.attrs({
										value: String(confidence),
										max: "1",
										"aria-label": `${option} probability`,
										...sx(styles.bar),
									}),
									h.span.children(`${option} ${percent.format(confidence)}`),
								),
					),
					step.input_tokens === undefined
						? null
						: h.small.attrs(sx(ui.muted)).children(`${step.input_tokens} input tokens`),
					step.output_tokens === undefined
						? null
						: h.small.attrs(sx(ui.muted)).children(`${step.output_tokens} output tokens`),
					step.started_at === undefined || step.finished_at === undefined
						? null
						: h.small
								.attrs(sx(ui.muted))
								.children(`${((step.finished_at - step.started_at) / 1000).toFixed(2)} s`),
				),
		),
	)
}
