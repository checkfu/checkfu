import { Command, Component, Mount, Renderer } from "effect/ui"
import { Effect, Option, Schema } from "effect"

const CONTROL = "a, button, input, select, textarea, summary, [tabindex='0']"

/**
 * Whether a page may place the focus: no control has it, or only one that is off.
 *
 * `KeepFocus` parks a lost focus on an element that is not a control, so that is not the person's choice.
 */
export const focusIsFree = (document: Document) => {
	const active = document.activeElement
	return active?.matches(CONTROL) !== true || active.matches(":disabled")
}

export const FocusOnMount = Mount.make(
	"dashboard/FocusOnMount",
	{
		args: {
			enabled: Schema.Boolean,
			preserveFormFocus: Schema.optionalKey(Schema.Boolean),
			onlyWhenUnfocused: Schema.optionalKey(Schema.Boolean),
			targetId: Schema.optionalKey(Schema.String),
			fromId: Schema.optionalKey(Schema.String),
			onlyFromId: Schema.optionalKey(Schema.String),
		},
	},
	(
		element: HTMLElement,
		{ enabled, preserveFormFocus, onlyWhenUnfocused, targetId, fromId, onlyFromId },
	) =>
		Effect.sync(() => {
			if (enabled) {
				element.ownerDocument.defaultView?.requestAnimationFrame(() => {
					const document = element.ownerDocument
					const focused = document.activeElement
					const free = focusIsFree(document)
					const formHasFocus =
						preserveFormFocus && !free && element.closest("form")?.contains(focused)
					// A step can take focus before the heading of its section gets a frame.
					const onTitle =
						focused?.matches("main h1") === true ||
						(element.matches("h2") &&
							focused?.matches("h3") &&
							element.closest("section")?.contains(focused))
					const canFocus =
						onlyFromId === undefined
							? !onlyWhenUnfocused ||
								(free && !onTitle) ||
								(fromId !== undefined && focused?.id === fromId)
							: focused?.id === onlyFromId
					if (element.isConnected && canFocus && !formHasFocus) {
						const target =
							targetId === undefined ? element : (document.getElementById(targetId) ?? element)
						target.focus()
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
		if (element !== undefined && focusIsFree(document)) {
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
