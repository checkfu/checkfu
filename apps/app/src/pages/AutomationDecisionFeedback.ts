import { Button, Callout, Field, Select } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { Command, Component, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Effect, Schema } from "effect"
import { apiRequest, errorMessage } from "../api.ts"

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
	Saved: {},
	Loaded: { calibration: Calibration },
	Failed: { error: Schema.String },
})

class DecisionFeedback extends Command.Service<DecisionFeedback>()("dashboard/DecisionFeedback", {
	args: {
		action: Schema.Literals(["save", "compare"]),
		run: Schema.String,
		automation: Schema.String,
		node: Schema.String,
		expected: Schema.String,
	},
	success: Message,
}) {
	static readonly layer = this.toLayer(({ action, run, automation, node, expected }) =>
		Effect.promise(async (signal) => {
			try {
				if (action === "save") {
					await apiRequest("automationRuns.labelDecision", {
						path: { automation_run_id: run, node },
						body: { expected_exit: expected },
						signal,
					})
					return Message.Saved()
				}
				const calibration = await apiRequest("automations.calibration", {
					path: { automation_id: automation, node },
					signal,
				})
				return Message.Loaded({ calibration })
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
		error: Schema.NullOr(Schema.String),
	}),
	message: Message,
	restore: false,
})
	.make({
		init: () => ({ expected: "", pending: false, saved: false, calibration: null, error: null }),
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
			Saved: ($) => $.evolve({ pending: false, saved: true, calibration: null }),
			Loaded: ($, { calibration }) => $.evolve({ pending: false, calibration }),
			Failed: ($, { error }) => $.evolve({ pending: false, error }),
		},
		view: (h, model) =>
			h.details.children(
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
							h.ul.children(
								model.calibration.candidates.map((candidate) =>
									h.li
										.key(String(candidate.sure_at))
										.children(
											`${score(candidate.sure_at)} threshold · ${score(candidate.accuracy)} accuracy · ${score(candidate.abstention)} abstention`,
										),
								),
							),
						),
			),
	})
	.pipe(Component.provide(DecisionFeedback.layer))
