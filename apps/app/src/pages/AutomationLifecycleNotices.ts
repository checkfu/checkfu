import { Callout } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Schema } from "effect"
import { ConfirmAction } from "../effect-ui/ConfirmAction.ts"

const Event = UiSchema.TaggedEnum({ Cancel: {}, Confirm: {} })

export const AutomationArchiveConfirmation = Html.component({
	name: "AutomationArchiveConfirmation",
	props: Schema.Struct({
		id: Schema.String,
		name: Schema.String,
		revision: Schema.Finite,
		pending: Schema.Boolean,
	}),
	model: Schema.Struct({}),
	message: Event,
	events: Event,
	restore: false,
}).make({
	init: () => ({}),
	update: {
		Cancel: ($) => $.emit(Event.Cancel()),
		Confirm: ($) => $.emit(Event.Confirm()),
	},
	view: (h) => {
		const { id, name, revision, pending } = h.props
		return ConfirmAction(h, {
			id,
			label: pending ? "Archiving…" : "Archive automation",
			description: `Archive ${name} (revision ${revision})? This stops new runs. Past runs stay available.`,
			pending,
			confirm: Event.Confirm(),
			cancel: Event.Cancel(),
		})
	},
})

const pauseGuidance = (reason: string | null): string => {
	switch (reason) {
		case "agent_unavailable":
			return "The selected agent or version is unavailable. Choose an available agent version, then resume the automation."
		case "environment_unavailable":
			return "The selected environment is unavailable. Choose an available environment, then resume the automation."
		case "resource_unavailable":
			return "An input required to start the session is unavailable. Check the failed run for details, correct the input, then resume the automation."
		case "judgment_credential_rejected":
		case "judgment_unavailable":
			return "Choose a working TypeSafe credential on the decision step or set a valid deployment key, then resume the automation."
		case "schedule_exhausted":
			return "The schedule has no upcoming runs. Update the schedule, then resume the automation."
		case "graph_unusable":
			return "A step of the workflow leads to a step that does not exist. Correct the workflow, then resume the automation."
		case null:
			return "This automation is paused. Check its latest run for details before resuming."
		default:
			return `This automation is paused (${reason}). Check its latest run for details before resuming.`
	}
}

export const AutomationPauseGuidance = Html.component({
	name: "AutomationPauseGuidance",
	props: Schema.Struct({ reason: Schema.NullOr(Schema.String) }),
	model: Schema.Struct({}),
	message: UiSchema.TaggedEnum({}),
	restore: false,
}).make({
	init: () => ({}),
	update: {},
	view: (h) => Callout(h, "info", [pauseGuidance(h.props.reason)]),
})

export const AutomationExportReady = Html.component({
	name: "AutomationExportReady",
	model: Schema.Null,
	message: Schema.Never,
	restore: false,
}).make({
	init: () => null,
	update: ($) => $.model,
	view: (h) =>
		h.p
			.attrs({ role: "status", ...sx(ui.hint) })
			.children(
				"Unzip the project and preview changes with ",
				h.code.attrs(sx(ui.code)).children("checkfu apply . --dry-run"),
				".",
			),
})
