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

export const FocusHistoryRow = Mount.make(
	"dashboard/FocusHistoryRow",
	{ args: { anchor: Schema.String } },
	(element: HTMLElement, { anchor }) =>
		Effect.sync(() => {
			const document = element.ownerDocument
			const view = document.defaultView
			const hash = `#${encodeURIComponent(anchor)}`
			if (view?.location.hash === hash) {
				const href = view.location.href
				view.requestAnimationFrame(() => {
					const active = document.activeElement
					const focusAtPageStart =
						active === null ||
						active === document.body ||
						active === element ||
						active.matches("main, main h1")
					if (
						view.location.href === href &&
						element.isConnected &&
						element.getClientRects().length > 0 &&
						focusAtPageStart
					) {
						element.focus()
					}
				})
			}
			return Component.noop
		}),
)
