import { Component, Mount } from "@effect/ui"
import { Effect, Schema } from "effect"

export const FocusOnMount = Mount.make(
	"dashboard/FocusOnMount",
	{ args: { enabled: Schema.Boolean } },
	(element: HTMLElement, { enabled }) =>
		Effect.sync(() => {
			if (enabled) {
				element.ownerDocument.defaultView?.requestAnimationFrame(() => {
					if (element.isConnected) {
						element.focus()
					}
				})
			}
			return Component.noop
		}),
)
