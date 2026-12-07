import { Component, Mount } from "effect/ui"
import { Effect, Schema } from "effect"

export const FocusOnMount = Mount.make(
	"dashboard/FocusOnMount",
	{
		args: {
			enabled: Schema.Boolean,
			preserveFormFocus: Schema.optionalKey(Schema.Boolean),
			onlyWhenUnfocused: Schema.optionalKey(Schema.Boolean),
			fromId: Schema.optionalKey(Schema.String),
		},
	},
	(element: HTMLElement, { enabled, preserveFormFocus, onlyWhenUnfocused, fromId }) =>
		Effect.sync(() => {
			if (enabled) {
				element.ownerDocument.defaultView?.requestAnimationFrame(() => {
					const document = element.ownerDocument
					const focused = document.activeElement
					const formHasFocus = preserveFormFocus && element.closest("form")?.contains(focused)
					const canFocus =
						!onlyWhenUnfocused ||
						focused === null ||
						focused === document.body ||
						(fromId !== undefined && focused.id === fromId)
					if (element.isConnected && canFocus && !formHasFocus) {
						element.focus()
					}
				})
			}
			return Component.noop
		}),
)

export const FocusFragmentTarget = Mount.make(
	"dashboard/FocusFragmentTarget",
	{
		args: {
			anchor: Schema.optionalKey(Schema.String),
			pathname: Schema.optionalKey(Schema.String),
		},
	},
	(element: HTMLElement, { anchor, pathname }) =>
		Effect.sync(() => {
			if (anchor === undefined) {
				return Component.noop
			}
			const document = element.ownerDocument
			const view = document.defaultView
			const hash = `#${encodeURIComponent(anchor)}`
			if (
				view?.location.hash === hash &&
				(pathname === undefined || view.location.pathname === pathname)
			) {
				const href = view.location.href
				view.requestAnimationFrame(() => {
					const active = document.activeElement
					const canFocus =
						active === null ||
						active === document.body ||
						active === element ||
						active.matches("main, main h1") ||
						(pathname !== undefined && active.closest<HTMLAnchorElement>("a[href]")?.href === href)
					if (
						view.location.href === href &&
						element.isConnected &&
						element.getClientRects().length > 0 &&
						canFocus
					) {
						element.focus()
					}
				})
			}
			return Component.noop
		}),
)
