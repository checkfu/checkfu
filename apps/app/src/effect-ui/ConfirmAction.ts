import { Button, Callout } from "@checkfu/ui/controls"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import { Component, Mount, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Schema } from "effect"

const styles = stylex.create({
	notice: { maxWidth: "42rem", display: "flex", flexDirection: "column", gap: space.md },
	actions: { display: "flex", flexWrap: "wrap", gap: space.md },
})

const FocusCancel = Mount.make("FocusConfirmationCancel", {}, (button: HTMLButtonElement) =>
	Effect.sync(() => {
		button.ownerDocument.defaultView?.requestAnimationFrame(() => {
			if (button.isConnected) {
				button.focus()
			}
		})
		return Component.noop
	}),
)

export const ConfirmAction = <M>(
	h: Html.H<M>,
	options: {
		id: string
		label: string
		description: string
		status?: string
		pending: boolean
		confirm: M
		cancel: M
	},
) =>
	Callout(h, "info", [
		h.div
			.attrs(sx(styles.notice))
			.on(
				"keydown",
				({ key, composing }) =>
					key === "Escape" && !composing && !options.pending ? options.cancel : undefined,
				{ preventDefault: true },
			)
			.children(
				h.p.attr("id", options.id + "-description").children(options.description),
				options.status === undefined ? null : h.p.attr("role", "status").children(options.status),
				h.div.attrs(sx(styles.actions)).children(
					Button(h, { variant: "destructive", size: "sm" })
						.attr("aria-describedby", options.id + "-description")
						.disabled(options.pending)
						.on("click", options.confirm)
						.children(options.label),
					Button(h, { variant: "ghost", size: "sm" })
						.attr("aria-describedby", options.id + "-description")
						.disabled(options.pending)
						.on("click", options.cancel)
						.onMount(FocusCancel())
						.children("Cancel"),
				),
			),
	]).attrs({ id: options.id, role: "group", "aria-labelledby": options.id + "-description" })

const ConfirmationEvent = UiSchema.TaggedEnum({ Confirm: {}, Cancel: {} })

export const ActionConfirmation = Html.component({
	name: "ActionConfirmation",
	props: Schema.Struct({
		id: Schema.String,
		label: Schema.String,
		description: Schema.String,
		pending: Schema.Boolean,
	}),
	model: Schema.Struct({}),
	message: ConfirmationEvent,
	events: ConfirmationEvent,
	restore: false,
}).make({
	init: () => ({}),
	update: {
		Confirm: ($) => $.emit(ConfirmationEvent.Confirm()),
		Cancel: ($) => $.emit(ConfirmationEvent.Cancel()),
	},
	view: (h) =>
		ConfirmAction(h, {
			...h.props,
			confirm: ConfirmationEvent.Confirm(),
			cancel: ConfirmationEvent.Cancel(),
		}),
})
