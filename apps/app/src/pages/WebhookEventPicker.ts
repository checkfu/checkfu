import { WebhookEventSubscription } from "@checkfu/sdk/Schemas"
import { Input } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import * as stylex from "@stylexjs/stylex"
import { Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { webhookEventGroups } from "../webhook-events.ts"

const styles = stylex.create({
	events: { display: "flex", flexDirection: "column", rowGap: space.lg, paddingTop: space.md },
	option: { display: "flex", alignItems: "center", gap: space.sm },
	text: { paddingInlineStart: "1.5rem" },
})

const Message = UiSchema.TaggedEnum({
	Searched: { value: Schema.String },
	Toggled: { event: WebhookEventSubscription },
})

export const WebhookEventPicker = Html.component({
	name: "WebhookEventPicker",
	props: Schema.Struct({
		events: Schema.Array(WebhookEventSubscription),
		disabled: Schema.Boolean,
	}),
	model: Schema.String,
	message: Message,
	events: UiSchema.TaggedEnum({ Changed: { events: Schema.Array(WebhookEventSubscription) } }),
	restore: false,
}).make({
	init: () => "",
	update: ($, message) => {
		if (message._tag === "Searched") {
			return $.set(message.value)
		}
		const { event } = message
		const { events } = $.props
		return $.emit({
			_tag: "Changed",
			events: events.includes(event)
				? events.filter((choice) => choice !== event)
				: event === "*"
					? [event]
					: [...events.filter((choice) => choice !== "*"), event],
		})
	},
	view: (h, search) => {
		const { events, disabled } = h.props
		const option = (event: WebhookEventSubscription, label: string, text: string) =>
			h.div.key(event).children(
				h.label.attrs(sx(styles.option)).children(
					h.input
						.attrs({ type: "checkbox", "aria-describedby": `webhook-event-${event}` })
						.checked(events.includes(event))
						.disabled(disabled)
						.on("change", Message.Toggled({ event })),
					label,
				),
				h.p
					.attrs({ id: `webhook-event-${event}`, ...sx(ui.controlHint, styles.text) })
					.children(text),
			)
		const groups = webhookEventGroups(search, events)
		return h.details.attr("open", "").children(
			h.summary.children(
				`Events (${events.includes("*") ? "all" : events.length || "choose at least one"})`,
			),
			h.div.attrs(sx(styles.events)).children(
				option("*", "All events", "Every event, also those added later."),
				...(events.includes("*")
					? []
					: [
							Input(h)
								.attrs({
									type: "search",
									"aria-label": "Search events",
									placeholder: "Search events, for example fails",
								})
								.value(search)
								.on("input", ({ value }) => Message.Searched({ value }))
								.on(
									"keydown",
									({ key }) => (key === "Enter" ? Message.Searched({ value: search }) : undefined),
									{ preventDefault: true },
								),
							...groups.map(({ title, choices }) =>
								h.fieldset
									.key(title)
									.children(
										h.legend.attrs(sx(ui.label)).children(title),
										...choices.map(({ event, text }) => option(event, event, text)),
									),
							),
							groups.length === 0
								? h.p.attrs({ role: "status", ...sx(ui.hint) }).children("No event matches.")
								: null,
						]),
			),
		)
	},
})
