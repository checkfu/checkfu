import { Button, Callout } from "@checkfu/ui/controls"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import { UiSchema } from "effect/ui"
import type { View } from "effect/ui"
import { Html } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Schema } from "effect"
import { FocusOnMount } from "./FocusOnMount.ts"

const styles = stylex.create({
	notice: { maxWidth: "42rem", display: "flex", flexDirection: "column", gap: space.md },
	actions: { display: "flex", flexWrap: "wrap", gap: space.md },
})

/** The irreversible action a vault or credential is asking about. */
export const Erasure = Schema.Literals(["archive", "delete"])

export const ConfirmAction = <M, C extends View.Children<M> = readonly []>(
	h: Html.H<M>,
	options: {
		id: string
		label: string
		description: string
		/** What else the action changes, shown before its button. */
		effects?: C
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
				options.effects ?? null,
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
						.onMount(FocusOnMount({ enabled: true }))
						.children("Cancel"),
				),
			),
	]).attrs({ id: options.id, role: "group", "aria-labelledby": options.id + "-description" })

const ConfirmationEvent = UiSchema.TaggedEnum({ Confirm: {}, Cancel: {} })

export const SessionArchiveConfirmation = Html.component({
	name: "SessionArchiveConfirmation",
	props: Schema.Struct({
		id: Schema.String,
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
			label: h.props.pending ? "Archiving…" : "Archive session",
			description:
				"Archiving stops any unfinished turn. You can still open this transcript and its saved files from Session history.",
			confirm: ConfirmationEvent.Confirm(),
			cancel: ConfirmationEvent.Cancel(),
		}),
})
