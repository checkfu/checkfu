import { Command, Component, Mount, Renderer } from "effect/ui"
import { Effect, Option, Schema } from "effect"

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

const FocusWhenLost = Command.make(
	"dashboard/FocusWhenLost",
	{ args: { ref: Renderer.Ref } },
	Effect.fnUntraced(function* ({ ref }) {
		yield* Effect.callback<void>((resume) => {
			const frame = requestAnimationFrame(() => resume(Effect.void))
			return Effect.sync(() => cancelAnimationFrame(frame))
		})
		const refs = yield* Renderer.Refs
		const element = Option.getOrUndefined<HTMLElement>(yield* refs.lookup(ref))
		const active = document.activeElement
		if (
			element !== undefined &&
			(active === null || active.contains(element) || active.matches("main h1"))
		) {
			element.focus()
		}
	}),
)

/**
 * Focuses an element after a request, unless the person has moved to another control meanwhile.
 *
 * The control that sent the request has to stay, disabled, until the answer.
 */
export const focusWhenLost = <N extends HTMLElement>(ref: Renderer.Ref<N>) =>
	FocusWhenLost.make({ ref }).pipe(Command.asNoop)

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
