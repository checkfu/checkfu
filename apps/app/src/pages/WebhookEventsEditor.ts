import { webhooksUpdate } from "@checkfu/sdk/fetch"
import { WebhookEventSubscription } from "@checkfu/sdk/Schemas"
import { Button, Callout } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, space } from "@checkfu/ui/tokens.stylex"
import * as stylex from "@stylexjs/stylex"
import { Effect, Schema } from "effect"
import { Command, Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { apiRequest, errorMessage } from "../api.ts"
import { FocusOnMount } from "../effect-ui/FocusOnMount.ts"
import { WebhookEventPicker } from "./WebhookEventPicker.ts"

const styles = stylex.create({
	form: { maxWidth: "36rem", display: "flex", flexDirection: "column", rowGap: space.lg },
	// The list is longer than a window: its buttons stay in view.
	actions: {
		display: "flex",
		alignItems: "center",
		gap: space.md,
		position: "sticky",
		bottom: 0,
		backgroundColor: color.background,
		borderTop: `1px solid ${color.border}`,
		paddingBlock: space.md,
	},
})

const Choice = Schema.Array(WebhookEventSubscription)
const isEvent = Schema.is(WebhookEventSubscription)

const Message = UiSchema.TaggedEnum({
	Changed: { events: Choice },
	Submitted: {},
	Saved: {},
	Failed: { message: Schema.String },
	Canceled: {},
})
const Events = UiSchema.TaggedEnum({ Saved: {}, Closed: {} })

class UpdateEvents extends Command.Service<UpdateEvents>()("dashboard/UpdateWebhookEvents", {
	args: { endpoint: Schema.String, events: Choice },
	success: Message,
}) {
	static readonly layer = this.toLayer(({ endpoint, events }) =>
		Effect.promise(async (signal) => {
			try {
				await apiRequest(webhooksUpdate, {
					path: { webhook_id: endpoint },
					body: { event_types: events },
					signal,
				})
				return Message.Saved()
			} catch (error) {
				return Message.Failed({ message: errorMessage(error) })
			}
		}),
	)
}

export const WebhookEventsEditor = Html.component({
	name: "WebhookEventsEditor",
	props: Schema.Struct({ endpoint: Schema.String, events: Schema.Array(Schema.String) }),
	model: Schema.Struct({
		events: Choice,
		saving: Schema.Boolean,
		error: Schema.NullOr(Schema.String),
	}),
	message: Message,
	events: Events,
	restore: false,
})
	.make({
		init: ({ props }) => ({ events: props.events.filter(isEvent), saving: false, error: null }),
		update: {
			Changed: ($, { events }) => ($.model.saving ? $.model : $.evolve({ events, error: null })),
			Submitted: ($) =>
				$.model.saving || $.model.events.length === 0
					? $.model
					: $.evolve({ saving: true, error: null }).run(
							UpdateEvents.make({ endpoint: $.props.endpoint, events: $.model.events }),
						),
			Saved: ($) => $.emit(Events.Saved()),
			Failed: ($, { message }) => $.evolve({ saving: false, error: message }),
			Canceled: ($) => ($.model.saving ? $.model : $.emit(Events.Closed())),
		},
		view: (h, { events, saving, error }) => {
			const gone = h.props.events.filter((event) => !isEvent(event))
			return h.form
				.attrs({ "aria-label": "Edit events", tabindex: "-1", ...sx(styles.form) })
				.onMount(FocusOnMount({ enabled: true, onlyWhenUnfocused: true }))
				.on("submit", Message.Submitted())
				.children(
					WebhookEventPicker(h, {
						props: { events, disabled: saving },
						onEmit: { Changed: Message.Changed },
					}),
					gone.length === 0
						? null
						: h.p
								.attrs(sx(ui.hint))
								.children(`No longer offered, and removed when you save: ${gone.join(", ")}.`),
					error === null ? null : Callout(h, "error", [error]),
					h.div.attrs({ "data-form-buttons": "", ...sx(styles.actions) }).children(
						Button(h, { type: "submit" })
							.disabled(saving || events.length === 0)
							.children(saving ? "Saving…" : "Save events"),
						Button(h, { variant: "outline" })
							.disabled(saving)
							.on("click", Message.Canceled())
							.children("Cancel"),
					),
				)
		},
	})
	.pipe(Component.provide([UpdateEvents.layer]))
