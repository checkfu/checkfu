import {
	automationRunsLabelDecision,
	automationsCalibration,
	automationsClearDecisionLabels,
} from "@checkfu/sdk/fetch"
import { Button, Callout, Field, Select } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { Command, Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Effect, Schema } from "effect"
import { apiRequest, errorMessage } from "../api.ts"
import { readAutomationScope, scopedAutomationClient } from "../automation-write-scope.ts"

const Calibration = Schema.Struct({
	samples: Schema.Finite,
	ignored: Schema.Finite,
	suggested_sure_at: Schema.NullOr(Schema.Finite),
	candidates: Schema.Array(
		Schema.Struct({
			sure_at: Schema.Finite,
			accuracy: Schema.NullOr(Schema.Finite),
			abstention: Schema.NullOr(Schema.Finite),
		}),
	),
})
const Message = UiSchema.TaggedEnum({
	Selected: { exit: Schema.String },
	Save: {},
	Compare: {},
	Candidate: { index: Schema.Int },
	ConfirmClear: { open: Schema.Boolean },
	Clear: {},
	Cleared: {},
	Saved: {},
	Loaded: { calibration: Calibration, scope: Schema.String },
	Failed: { error: Schema.String },
})

class DecisionFeedback extends Command.Service<DecisionFeedback>()("dashboard/DecisionFeedback", {
	args: {
		action: Schema.Literals(["save", "compare", "clear"]),
		scope: Schema.optionalKey(Schema.String),
		run: Schema.String,
		automation: Schema.String,
		node: Schema.String,
		expected: Schema.String,
	},
	success: Message,
}) {
	static readonly layer = this.toLayer(({ action, run, automation, node, expected, scope }) =>
		Effect.promise(async (signal) => {
			try {
				if (action === "save") {
					await apiRequest(automationRunsLabelDecision, {
						path: { automation_run_id: run, node },
						body: { expected_exit: expected },
						signal,
					})
					return Message.Saved()
				}
				const path = { automation_id: automation, node }
				if (action === "clear") {
					if (scope === undefined) {
						return Message.Failed({ error: "Reload the calibration before clearing labels." })
					}
					await scopedAutomationClient(scope)(automationsClearDecisionLabels, { path, signal })
					return Message.Cleared()
				}
				const owner = await readAutomationScope(signal)
				const calibration = await scopedAutomationClient(owner)(automationsCalibration, {
					path,
					signal,
				})
				return Message.Loaded({ calibration, scope: owner })
			} catch (error) {
				return Message.Failed({ error: errorMessage(error) })
			}
		}),
	)
}

const percent = new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 1 })
const score = (value: number | null) => (value === null ? "—" : percent.format(value))

export const AutomationDecisionFeedback = Html.component({
	name: "AutomationDecisionFeedback",
	props: Schema.Struct({
		automation: Schema.String,
		run: Schema.String,
		node: Schema.String,
		options: Schema.Array(Schema.String),
	}),
	model: Schema.Struct({
		expected: Schema.String,
		pending: Schema.Boolean,
		saved: Schema.Boolean,
		calibration: Schema.NullOr(Calibration),
		scope: Schema.optionalKey(Schema.String),
		candidate: Schema.Int,
		confirmClear: Schema.Boolean,
		cleared: Schema.Boolean,
		error: Schema.NullOr(Schema.String),
	}),
	message: Message,
	restore: false,
})
	.make({
		init: () => ({
			expected: "",
			pending: false,
			saved: false,
			calibration: null,
			candidate: 0,
			confirmClear: false,
			cleared: false,
			error: null,
		}),
		update: {
			Selected: ($, { exit }) => $.evolve({ expected: exit, saved: false, error: null }),
			Save: ($) =>
				$.evolve({ pending: true, error: null }).run(
					DecisionFeedback.make({ ...$.props, action: "save", expected: $.model.expected }),
				),
			Compare: ($) =>
				$.evolve({ pending: true, error: null }).run(
					DecisionFeedback.make({ ...$.props, action: "compare", expected: "" }),
				),
			Candidate: ($, { index }) => $.evolve({ candidate: index }),
			ConfirmClear: ($, { open }) => $.evolve({ confirmClear: open }),
			Clear: ($) =>
				!$.model.confirmClear || $.model.pending || $.model.scope === undefined
					? $.model
					: $.evolve({ pending: true, error: null }).run(
							DecisionFeedback.make({
								...$.props,
								action: "clear",
								expected: "",
								scope: $.model.scope,
							}),
						),
			Cleared: ($) =>
				$.evolve({
					pending: false,
					saved: false,
					confirmClear: false,
					cleared: true,
					calibration: null,
				}),
			Saved: ($) => $.evolve({ pending: false, saved: true, cleared: false, calibration: null }),
			Loaded: ($, { calibration, scope }) =>
				$.evolve({
					pending: false,
					calibration,
					scope,
					candidate: Math.max(
						0,
						calibration.candidates.findIndex(
							({ sure_at }) => sure_at === calibration.suggested_sure_at,
						),
					),
					confirmClear: false,
					cleared: false,
				}),
			Failed: ($, { error }) => $.evolve({ pending: false, error }),
		},
		view: (h, model) => {
			const { calibration } = model
			const selected = calibration?.candidates[model.candidate]
			return h.details.children(
				h.summary.children(`Label decision at ${h.props.node}`),
				Field(
					h,
					{ id: `${h.props.run}-${h.props.node}-answer`, label: "Expected answer" },
					(attrs) => [
						Select(h)
							.attrs(attrs)
							.value(model.expected)
							.on("change", ({ value }) => Message.Selected({ exit: value }))
							.children(
								h.option.attr("value", "").children("Choose an answer"),
								...h.props.options.map((option) =>
									h.option.key(option).attr("value", option).children(option),
								),
							),
					],
				),
				Button(h, { size: "sm", variant: "outline" })
					.disabled(model.pending || model.expected === "")
					.on("click", Message.Save())
					.children("Save answer"),
				Button(h, { size: "sm", variant: "outline" })
					.disabled(model.pending)
					.on("click", Message.Compare())
					.children("Compare thresholds"),
				model.saved ? h.p.attr("role", "status").attrs(sx(ui.hint)).children("Answer saved") : null,
				model.error === null ? null : Callout(h, "error", [model.error]),
				model.cleared ? h.p.attr("role", "status").children("Decision labels cleared.") : null,
				model.calibration === null
					? null
					: h.div.children(
							h.p.children(`${model.calibration.samples} labelled examples`),
							model.calibration.ignored > 0
								? h.p.children(`${model.calibration.ignored} answers unavailable in this question`)
								: null,
							model.calibration.suggested_sure_at === null
								? null
								: h.p.children(`Suggested threshold ${score(model.calibration.suggested_sure_at)}`),
							selected === undefined || calibration === null || calibration.samples === 0
								? null
								: [
										Field(
											h,
											{
												id: `${h.props.run}-${h.props.node}-threshold`,
												label: "Compare historical results by threshold",
											},
											(attrs) => [
												h.input
													.attrs({
														...attrs,
														type: "range",
														min: "0",
														max: String(calibration.candidates.length - 1),
														"aria-valuetext": score(selected.sure_at),
													})
													.value(String(model.candidate))
													.on("input", ({ value }) => Message.Candidate({ index: Number(value) })),
											],
										),
										h.p
											.attr("role", "status")
											.children(
												`${score(selected.sure_at)} threshold · ${score(selected.accuracy)} accuracy · ${score(selected.abstention)} abstention`,
											),
									],
							model.calibration.samples + model.calibration.ignored === 0
								? null
								: model.confirmClear
									? h.div.children(
											h.p.children("Delete all stored decision labels for this step?"),
											Button(h, { size: "sm", variant: "outline" })
												.disabled(model.pending)
												.on("click", Message.ConfirmClear({ open: false }))
												.children("Keep labels"),
											Button(h, { size: "sm", variant: "destructive" })
												.disabled(model.pending)
												.on("click", Message.Clear())
												.children(model.pending ? "Clearing…" : "Clear decision labels"),
										)
									: Button(h, { size: "sm", variant: "outline" })
											.disabled(model.pending)
											.on("click", Message.ConfirmClear({ open: true }))
											.children("Clear labels"),
						),
			)
		},
	})
	.pipe(Component.provide(DecisionFeedback.layer))
