import { Component, Mount } from "@effect/ui"
import { Effect, Schema } from "effect"

export const FocusOnMount = Mount.make(
	"dashboard/FocusOnMount",
	{
		args: {
			enabled: Schema.Boolean,
			preserveFormFocus: Schema.optionalKey(Schema.Boolean),
		},
	},
	(element: HTMLElement, { enabled, preserveFormFocus }) =>
		Effect.sync(() => {
			if (enabled) {
				element.ownerDocument.defaultView?.requestAnimationFrame(() => {
					const focused = element.ownerDocument.activeElement
					const formHasFocus = preserveFormFocus && element.closest("form")?.contains(focused)
					if (element.isConnected && !formHasFocus) {
						element.focus()
					}
				})
			}
			return Component.noop
		}),
)
