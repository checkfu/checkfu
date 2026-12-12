import { Button, Callout } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { Command, Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Effect, Schema } from "effect"
import { errorMessage } from "../api.ts"
import { workflowApi } from "../workflow-api.ts"

const Message = UiSchema.TaggedEnum({
	Load: {},
	Confirm: { active: Schema.Boolean },
	Reset: {},
	Received: { values: Schema.JsonObject, cleared: Schema.Boolean },
	Failed: { text: Schema.String, cleared: Schema.Boolean },
})

class ReadState extends Command.Service<ReadState>()("dashboard/ReadAutomationState", {
	args: { id: Schema.String, reset: Schema.Boolean },
	success: Message,
}) {
	static readonly layer = this.toLayer(({ id, reset }) =>
		Effect.promise(async (signal) => {
			let cleared = false
			try {
				if (reset) {
					await workflowApi.resetState(id, signal)
					cleared = true
				}
				const { values } = await workflowApi.state(id, signal)
				return Message.Received({ values, cleared })
			} catch (error) {
				return Message.Failed({ text: errorMessage(error), cleared })
			}
		}),
	)
}

export const AutomationStateControls = Html.component({
	name: "AutomationStateControls",
	props: Schema.Struct({ id: Schema.String, archived: Schema.Boolean }),
	model: Schema.Struct({
		values: Schema.NullOr(Schema.JsonObject),
		error: Schema.NullOr(Schema.String),
		confirm: Schema.Boolean,
		cleared: Schema.Boolean,
	}),
	message: Message,
	restore: false,
})
	.make({
		init: () => ({ values: null, error: null, confirm: false, cleared: false }),
		update: {
			Load: ($) => $.run(ReadState.make({ id: $.props.id, reset: false })),
			Confirm: ($, { active }) => $.evolve({ confirm: active }),
			Reset: ($) =>
				$.model.confirm && !$.props.archived
					? $.evolve({ confirm: false }).run(ReadState.make({ id: $.props.id, reset: true }))
					: $.model,
			Received: ($, { values, cleared }) => $.evolve({ values, cleared, error: null }),
			Failed: ($, { text, cleared }) =>
				$.evolve({ error: text, cleared, ...(cleared ? { values: null } : {}) }),
		},
		view: (h, model) => {
			const busy = h.isRunning(ReadState)
			const button = (label: string, message: typeof Message.Type) =>
				Button(h, { size: "sm", variant: "outline" })
					.disabled(busy)
					.on("click", message)
					.children(label)
			return h.div.children(
				button(
					model.values === null ? "Read Automation state" : "Refresh Automation state",
					Message.Load(),
				),
				busy ? h.p.attr("role", "status").children("Reading Automation state…") : null,
				model.error === null ? null : Callout(h, "error", [model.error]),
				model.cleared ? h.p.attr("role", "status").children("Automation state cleared.") : null,
				model.values === null
					? null
					: Object.keys(model.values).length === 0
						? h.p.attrs(sx(ui.muted)).children("No saved values.")
						: h.pre.attrs(sx(ui.code)).children(JSON.stringify(model.values, null, 2)),
				model.confirm
					? [
							h.p.children("Clear the values that scripts share across runs?"),
							button("Clear state", Message.Reset()),
							button("Cancel", Message.Confirm({ active: false })),
						]
					: h.props.archived || model.values === null || Object.keys(model.values).length === 0
						? null
						: button("Reset Automation state", Message.Confirm({ active: true })),
			)
		},
	})
	.pipe(Component.provide(ReadState.layer))
