import { agentsChangeExperiment } from "@checkfu/sdk/fetch"
import { Button, Callout } from "@checkfu/ui/controls"
import { Command, Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Effect, Schema } from "effect"
import { apiRequest, errorMessage } from "../api.ts"
import { GetRunningExperiment, RunningExperiment } from "../effect-ui/AgentExperimentRead.ts"
import { GetAgent } from "../effect-ui/AgentReads.ts"
import { CatalogChanged } from "../effect-ui/Collection.ts"
import { ConfirmAction } from "../effect-ui/ConfirmAction.ts"
import { focusWhenLost } from "../effect-ui/FocusOnMount.ts"
import { valueOf } from "../effect-ui/query-result.ts"
import { runCost, seconds } from "../session-usage-format.ts"

const percent = (share: number) => `${Math.round(share * 100)}%`

/** How one version did so far, with how sure its completion rate is. */
const resultText = (
	version: number,
	{
		runs,
		completed,
		completion_95,
		p50_duration_ms,
		cost_micro_usd,
		unpriced_requests,
	}: (typeof RunningExperiment.Type)["results"]["candidate"],
) => {
	if (runs === 0) {
		return `v${version}: no finished runs yet`
	}
	const interval =
		completion_95 === null
			? ""
			: ` (95% interval ${percent(completion_95.low)} to ${percent(completion_95.high)})`
	return `v${version}: ${completed} of ${runs} runs completed${interval}, median ${seconds(p50_duration_ms)}, ${runCost(cost_micro_usd, unpriced_requests)}`
}

const Change = {
	type: Schema.Literals(["promote", "discard"]),
	/** As it was when the person was asked, so a change made since then is refused. */
	experiment: RunningExperiment,
}
const State = UiSchema.TaggedEnum({
	Idle: {},
	Asking: Change,
	Saving: Change,
	Failed: { error: Schema.String },
	Saved: { text: Schema.String },
})
const Message = UiSchema.TaggedEnum({
	Ask: Change,
	Cancel: {},
	Confirm: {},
	Failed: { error: Schema.String },
	Saved: { text: Schema.String },
})
const Notice = Html.ref("AgentExperiment.notice", "div")

class ChangeExperiment extends Command.Service<ChangeExperiment>()(
	"dashboard/ChangeAgentExperiment",
	{
		args: { id: Schema.String, ...Change },
		success: Message,
		invalidates: ({ id }) => [
			GetRunningExperiment.entry({ id }),
			GetAgent.entry({ id }),
			CatalogChanged,
		],
	},
) {
	static readonly layer = this.toLayer(({ id, type, experiment }) =>
		Effect.promise(async (signal) => {
			try {
				await apiRequest(agentsChangeExperiment, {
					path: { agent_id: id },
					body: { type, confirmation: experiment.confirmation },
					signal,
				})
				return Message.Saved({
					text:
						type === "promote"
							? `Experiment over: new sessions get v${experiment.candidate}.`
							: `Experiment over: new sessions get v${experiment.baseline} again, published as v${experiment.candidate + 1}.`,
				})
			} catch (error) {
				return Message.Failed({ error: errorMessage(error) })
			}
		}),
	)
}

export const AgentExperiment = Html.component({
	name: "AgentExperiment",
	props: Schema.Struct({ id: Schema.String }),
	model: State,
	message: Message,
	restore: false,
	queries: {
		experiment: { query: GetRunningExperiment, args: ({ props: { id } }) => ({ id }) },
	},
})
	.make({
		init: () => State.Idle(),
		update: {
			Ask: ($, { type, experiment }) =>
				$.model._tag === "Saving" ? $.model : State.Asking({ type, experiment }),
			Cancel: ($) =>
				$.model._tag === "Asking" ? $.set(State.Idle()).run(focusWhenLost(Notice)) : $.model,
			Confirm: ($) => {
				if ($.model._tag !== "Asking") {
					return $.model
				}
				const { type, experiment } = $.model
				return $.set(State.Saving({ type, experiment })).run(
					ChangeExperiment.make({ id: $.props.id, type, experiment }),
				)
			},
			Failed: ($, { error }) => $.set(State.Failed({ error })).run(focusWhenLost(Notice)),
			Saved: ($, { text }) => $.set(State.Saved({ text })).run(focusWhenLost(Notice)),
		},
		view: (h, state) => {
			const notice = h.div.ref(Notice).attr("tabindex", "-1")
			if (state._tag === "Saved") {
				return notice.children(h.p.attr("role", "status").children(state.text))
			}
			const experiment = valueOf(h.queries.experiment) ?? null
			const results = (running: typeof RunningExperiment.Type) =>
				h.ul.children(
					h.li.children(resultText(running.candidate, running.results.candidate)),
					h.li.children(resultText(running.baseline, running.results.baseline)),
				)
			const failure = state._tag === "Failed" ? Callout(h, "error", [state.error]) : null
			if (state._tag === "Asking" || state._tag === "Saving") {
				const { type } = state
				const { baseline, candidate } = state.experiment
				return notice.children(
					results(state.experiment),
					ConfirmAction(h, {
						id: "agent-experiment-confirmation",
						label: type === "promote" ? `Promote v${candidate}` : `Discard v${candidate}`,
						description:
							type === "promote"
								? `End the experiment and give v${candidate} to all new sessions? Existing sessions keep their version.`
								: `End the experiment and publish v${baseline} again as v${candidate + 1} for all new sessions? Existing sessions keep their version.`,
						pending: state._tag === "Saving",
						confirm: Message.Confirm(),
						cancel: Message.Cancel(),
					}),
				)
			}
			return notice.children(
				failure,
				experiment === null
					? null
					: Callout(h, "info", [
							`Experiment running: ${experiment.share}% of new sessions get v${experiment.candidate}, the others v${experiment.baseline}. `,
							results(experiment),
							Button(h, { size: "sm", variant: "outline" })
								.on("click", Message.Ask({ type: "promote", experiment }))
								.children("Promote"),
							" ",
							Button(h, { size: "sm", variant: "outline" })
								.on("click", Message.Ask({ type: "discard", experiment }))
								.children("Discard"),
						]),
			)
		},
	})
	.pipe(Component.provide([GetRunningExperiment.layer, ChangeExperiment.layer]))
