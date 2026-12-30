import {
	agentsTestInstructionSuggestions,
	agentsUpdate,
	evalRunsCreate,
	evalRunsRetrieve,
} from "@checkfu/sdk/fetch"
import { Chip, DataTable } from "@checkfu/ui/collection"
import type { Tone } from "@checkfu/ui/chip-styles"
import { Button, Callout, Select } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import * as stylex from "@stylexjs/stylex"
import { Command, Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Effect, Schema } from "effect"
import { apiRequest, errorMessage } from "../api.ts"
import { GetAgent } from "../effect-ui/AgentReads.ts"
import { SuggestInstructions, SuggestionsChanged } from "../effect-ui/AgentSuggestionReads.ts"
import type { InstructionChange, RunTotals } from "../effect-ui/AgentSuggestionReads.ts"
import { ListEvalSets, RefreshEvals } from "../effect-ui/EvalReads.ts"
import { retryButton } from "../effect-ui/RetryButton.ts"
import { ConfirmAction } from "../effect-ui/ConfirmAction.ts"
import { errorOf, listOf, valueOf } from "../effect-ui/query-result.ts"

const styles = stylex.create({
	page: { display: "grid", gap: space.lg },
	controls: { display: "flex", alignItems: "end", flexWrap: "wrap", gap: space.sm },
	field: { display: "grid", gap: space.xs },
	change: { overflowWrap: "anywhere", whiteSpace: "pre-wrap" },
})

const Message = UiSchema.TaggedEnum({
	MoreSets: {},
	RetrySets: {},
	PickedSet: { id: Schema.String },
	ClickedTest: {},
	ClickedAgain: { run: Schema.String },
	Tested: {},
	ClickedApply: { version: Schema.Finite, system: Schema.String },
	CancelApply: {},
	ConfirmApply: {},
	Applied: { version: Schema.Finite, previous: Schema.NullOr(Schema.String) },
	ClickedUndo: {},
	Undone: {},
	Failed: { message: Schema.String },
})
type Message = typeof Message.Type

// One write at a time. An applied change can be undone until another is asked for.
const Step = UiSchema.TaggedEnum({
	Idle: {},
	Testing: {},
	Confirming: { version: Schema.Finite, system: Schema.String },
	Applying: {},
	Applied: { version: Schema.Finite, previous: Schema.NullOr(Schema.String) },
	Undoing: { version: Schema.Finite, previous: Schema.NullOr(Schema.String) },
	Failed: { message: Schema.String },
})
type Step = typeof Step.Type

const Props = Schema.Struct({
	agent: Schema.String,
	version: Schema.Finite,
	system: Schema.NullOr(Schema.String),
})

class TestChanges extends Command.Service<TestChanges>()("dashboard/TestInstructionChanges", {
	args: { agent: Schema.String, evalSet: Schema.String },
	success: Message,
	invalidates: () => [SuggestionsChanged],
}) {
	static readonly layer = this.toLayer(({ agent, evalSet }) =>
		Effect.promise(async () => {
			try {
				await apiRequest(agentsTestInstructionSuggestions, {
					path: { agent_id: agent },
					body: { eval_set_id: evalSet },
				})
				return Message.Tested()
			} catch (error) {
				return Message.Failed({ message: errorMessage(error) })
			}
		}),
	)
}

/** Starts a test again as it was. Its key is the run's, so one run without an answer is replaced once. */
class TestAgain extends Command.Service<TestAgain>()("dashboard/TestInstructionsAgain", {
	args: { run: Schema.String },
	success: Message,
	invalidates: () => [SuggestionsChanged],
}) {
	static readonly layer = this.toLayer(({ run }) =>
		Effect.promise(async () => {
			try {
				const { eval_set_id, eval_set_version, agent_id, agent_version, system } = await apiRequest(
					evalRunsRetrieve,
					{ path: { eval_run_id: run } },
				)
				await apiRequest(evalRunsCreate, {
					body: {
						eval_set_id,
						eval_set_version,
						agent_id,
						agent_version,
						...(system === null ? {} : { system }),
					},
					idempotencyKey: `instruction-test-again-${run}`,
				})
				return Message.Tested()
			} catch (error) {
				return Message.Failed({ message: errorMessage(error) })
			}
		}),
	)
}

class SaveInstructions extends Command.Service<SaveInstructions>()("dashboard/SaveInstructions", {
	args: {
		agent: Schema.String,
		version: Schema.Finite,
		system: Schema.NullOr(Schema.String),
		previous: Schema.NullOr(Schema.String),
		undo: Schema.Boolean,
	},
	success: Message,
	invalidates: ({ agent }) => [SuggestionsChanged, GetAgent.entry({ id: agent })],
}) {
	static readonly layer = this.toLayer(({ agent, version, system, previous, undo }) =>
		Effect.promise(async () => {
			try {
				const saved = await apiRequest(agentsUpdate, {
					path: { agent_id: agent },
					body: { version, system },
				})
				return undo ? Message.Undone() : Message.Applied({ version: saved.version, previous })
			} catch (error) {
				return Message.Failed({ message: errorMessage(error) })
			}
		}),
	)
}

const verdicts: Record<NonNullable<InstructionChange["test"]>["better"], readonly [string, Tone]> =
	{
		suggestion: ["Better", "green"],
		current: ["Worse", "red"],
		tie: ["Same", "gray"],
		undecided: ["Running", "blue"],
	}

const passed = (run: RunTotals) =>
	run.status === "completed"
		? `${run.summary.passed}/${run.summary.cases} passed`
		: `${run.summary.settled}/${run.summary.cases} done${run.waiting === null ? "" : `. ${run.waiting}`}`

const busy = (step: Step) =>
	step._tag === "Testing" || step._tag === "Applying" || step._tag === "Undoing"

/** Instruction changes suggested for an agent's open failure issues, tested on an eval set before one is applied. */
export const AgentInstructionSuggestions = Html.component({
	name: "AgentInstructionSuggestions",
	props: Props,
	model: Schema.Struct({ evalSet: Schema.NullOr(Schema.String), step: Step }),
	message: Message,
	queries: {
		suggestions: {
			query: SuggestInstructions,
			dropPrevious: true,
			args: ({ props, model }) => ({ agent: props.agent, evalSet: model.evalSet }),
		},
		sets: { query: ListEvalSets, args: () => ({}) },
	},
	restore: false,
})
	.make({
		init: () => ({ evalSet: null, step: Step.Idle() }),
		update: {
			MoreSets: ($) => $.loadMore("sets"),
			RetrySets: ($) =>
				valueOf($.queries.sets)?.more._tag === "Failed"
					? $.loadMore("sets")
					: $.run(RefreshEvals.make({})),
			PickedSet: ($, { id }) => $.evolve({ evalSet: id === "" ? null : id }),
			ClickedTest: ($) =>
				$.model.evalSet === null || busy($.model.step)
					? $.model
					: $.evolve({ step: Step.Testing() }).run(
							TestChanges.make({ agent: $.props.agent, evalSet: $.model.evalSet }),
						),
			ClickedAgain: ($, { run }) =>
				busy($.model.step)
					? $.model
					: $.evolve({ step: Step.Testing() }).run(TestAgain.make({ run })),
			Tested: ($) => $.evolve({ step: Step.Idle() }),
			ClickedApply: ($, { version, system }) =>
				busy($.model.step) ? $.model : $.evolve({ step: Step.Confirming({ version, system }) }),
			CancelApply: ($) => $.evolve({ step: Step.Idle() }),
			ConfirmApply: ($) => {
				const { step } = $.model
				return step._tag !== "Confirming" || step.version !== $.props.version
					? $.model
					: $.evolve({ step: Step.Applying() }).run(
							SaveInstructions.make({
								agent: $.props.agent,
								version: step.version,
								system: step.system,
								previous: $.props.system,
								undo: false,
							}),
						)
			},
			Applied: ($, applied) => $.evolve({ step: Step.Applied(applied) }),
			ClickedUndo: ($) => {
				const { step } = $.model
				return step._tag !== "Applied"
					? $.model
					: $.evolve({ step: Step.Undoing(step) }).run(
							SaveInstructions.make({
								agent: $.props.agent,
								version: step.version,
								system: step.previous,
								previous: step.previous,
								undo: true,
							}),
						)
			},
			Undone: ($) => $.evolve({ step: Step.Idle() }),
			Failed: ($, { message }) => $.evolve({ step: Step.Failed({ message }) }),
		},
		view: (h, { evalSet, step }) => {
			const suggestions = listOf(h.queries.suggestions, ({ data }) => data)
			const stale = suggestions !== undefined && suggestions.agent_version !== h.props.version
			const result = stale ? undefined : suggestions
			const error = errorOf(h.queries.suggestions)
			const sets = listOf(h.queries.sets, ({ items }) => items)
			const setsError =
				errorOf(h.queries.sets) ?? (sets?.more._tag === "Failed" ? sets.more.error : undefined)
			const choices = sets?.items ?? []
			const pending = busy(step)
			const again = (run: RunTotals, name: string) =>
				h.span.children(
					Chip(h, "No answer", "gray"),
					h.span.children(" No case finished."),
					" ",
					Button(h, { variant: "outline", size: "sm" })
						.disabled(pending)
						.attr("aria-label", `Run the test of ${name} again`)
						.on("click", Message.ClickedAgain({ run: run.eval_run_id }))
						.children("Run again"),
					h.span
						.attrs(sx(ui.hint))
						.children(
							` Runs ${run.summary.cases} ${run.summary.cases === 1 ? "case" : "cases"} again. Each case, and each question of a rubric, costs model calls.`,
						),
				)
			const reviewChanged = step._tag === "Confirming" && step.version !== h.props.version
			return h.section
				.attrs({ "aria-label": "Suggested instructions", ...sx(styles.page) })
				.children(
					h.p
						.attrs(sx(ui.muted))
						.children(
							"Each open failure issue an instruction can help with suggests one sentence to add. Test the changes on an eval set to see which passes more cases than the current instructions, then apply one as a new version.",
						),
					h.div.attrs(sx(styles.controls)).children(
						h.label.attrs(sx(styles.field)).children(
							h.span.attrs(sx(ui.label)).children("Eval set"),
							Select(h)
								.disabled(choices.length === 0)
								.value(evalSet ?? "")
								.on("change", ({ value }) => Message.PickedSet({ id: value }))
								.children(
									h.option
										.attrs({ value: "" })
										.children(
											choices.length > 0
												? "Choose an eval set"
												: setsError !== undefined
													? "Eval sets unavailable"
													: sets === undefined
														? "Loading eval sets…"
														: "No eval sets",
										),
									...choices.map((set) => h.option.attrs({ value: set.id }).children(set.name)),
								),
						),
						sets === undefined || sets.more._tag === "End" || sets.more._tag === "Failed"
							? null
							: Button(h, { variant: "outline" })
									.disabled(sets.more._tag === "Loading")
									.on("click", Message.MoreSets())
									.children("Load more eval sets"),
						Button(h, { variant: "outline" })
							.disabled(
								!choices.some((set) => set.id === evalSet) ||
									pending ||
									result === undefined ||
									result.data.length === 0,
							)
							.on("click", Message.ClickedTest())
							.children(step._tag === "Testing" ? "Starting runs…" : "Test changes"),
					),
					setsError === undefined
						? null
						: Callout(h, "error", [
								setsError.message,
								retryButton(h, setsError, Message.RetrySets()),
							]),
					step._tag === "Failed" ? Callout(h, "error", [step.message]) : null,
					step._tag === "Applied" || step._tag === "Undoing"
						? Callout(h, "info", [
								h.span.attr("role", "status").children(`Applied as version ${step.version}. `),
								Button(h, { variant: "outline", size: "sm" })
									.disabled(step._tag === "Undoing")
									.on("click", Message.ClickedUndo())
									.children(step._tag === "Undoing" ? "Undoing…" : "Undo"),
							])
						: null,
					stale || reviewChanged
						? Callout(h, "info", [
								stale
									? "The agent changed. Refresh to load suggestions for the current version."
									: "The agent changed. Review the new suggestions before applying a change.",
							])
						: step._tag !== "Confirming"
							? null
							: ConfirmAction(h, {
									id: "apply-instruction-change",
									label: "Apply as a new version",
									description: `Save these instructions as version ${step.version + 1}? Sessions started after this use them.`,
									pending: false,
									confirm: Message.ConfirmApply(),
									cancel: Message.CancelApply(),
								}),
					result === undefined
						? stale
							? null
							: error === undefined
								? h.p.attr("role", "status").children("Loading suggestions…")
								: Callout(h, "error", [error.message])
						: result.data.length === 0
							? h.p
									.attrs(sx(ui.muted))
									.children(
										"No open failure issue of this version has a suggested instruction change.",
									)
							: [
									result.baseline === null
										? null
										: result.baseline.answered
											? h.p
													.attrs(sx(ui.muted))
													.children(
														`Current instructions: ${passed(result.baseline)}${result.baseline.waiting === null ? "." : ""}`,
													)
											: h.p.children(
													"Current instructions: ",
													again(result.baseline, "the current instructions"),
												),
									DataTable(h, {
										label: "Suggested instruction changes",
										empty: "No suggested changes.",
										stackOnSmall: true,
										rows: result.data,
										rowKey: (change) => change.issue_id,
										columns: [
											{ key: "error", heading: "Error", cell: (change) => change.error_type },
											{
												key: "change",
												heading: "Change",
												style: styles.change,
												cell: (change) => change.change,
											},
											{
												key: "test",
												heading: "Eval run",
												cell: (change) => {
													if (change.test === null) {
														return evalSet === null ? "Choose an eval set" : "Not tested"
													}
													if (!change.test.answered) {
														return again(change.test, `the change for ${change.error_type}`)
													}
													const [label, tone] =
														result.baseline?.answered === false
															? (["Not compared", "gray"] as const)
															: change.test.waiting === null
																? verdicts[change.test.better]
																: (["Waiting", "gray"] as const)
													return h.span.children(Chip(h, label, tone), " ", passed(change.test))
												},
											},
											{
												key: "apply",
												heading: "Apply",
												cell: (change) =>
													Button(h, { variant: "outline", size: "sm" })
														.disabled(pending)
														.attr("aria-label", `Apply the change for ${change.error_type}`)
														.on(
															"click",
															Message.ClickedApply({
																version: result.agent_version,
																system: change.system,
															}),
														)
														.children("Apply"),
											},
										],
									}),
								],
				)
		},
	})
	.pipe(
		Component.provide([
			SuggestInstructions.layer,
			ListEvalSets.layer,
			RefreshEvals.layer,
			TestChanges.layer,
			TestAgain.layer,
			SaveInstructions.layer,
		]),
	)
