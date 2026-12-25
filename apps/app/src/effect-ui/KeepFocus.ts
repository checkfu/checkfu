import { Component, Mount } from "effect/ui"
import { Effect, Schema, Stream } from "effect"

const CONTROL = "a, button, input, select, textarea, summary"

const isElement = (node: Node): node is HTMLElement => node.nodeType === Node.ELEMENT_NODE

const elementFrom = (node: Node | null, step: "nextSibling" | "previousSibling") => {
	let next = node
	while (next !== null && !isElement(next)) {
		next = next[step]
	}
	return next
}

/** The element that stood next to what a mutation removed, else the one that held it. */
const besides = (record: MutationRecord): HTMLElement | null =>
	elementFrom(record.nextSibling, "nextSibling") ??
	elementFrom(record.previousSibling, "previousSibling") ??
	(isElement(record.target) ? record.target : null)

const takesFocus = (element: HTMLElement): boolean => {
	const document = element.ownerDocument
	const lent = !element.matches(CONTROL) && !element.hasAttribute("tabindex")
	if (lent) {
		element.setAttribute("tabindex", "-1")
	}
	element.focus({ preventScroll: true })
	if (document.activeElement !== element) {
		if (lent) {
			element.removeAttribute("tabindex")
		}
		return false
	}
	if (lent) {
		element.addEventListener("blur", () => element.removeAttribute("tabindex"), { once: true })
	}
	return true
}

/**
 * Gives the focus a place when the element that holds it is removed or was disabled for a while.
 *
 * An element that is enabled again gets the focus back. For a removed one, the focus goes to the
 * control it came from when the page moved it there, else to what stood beside it. That is never
 * another control, since a repeated Enter would press it.
 */
export const keepFocus = (main: HTMLElement) => {
	const document = main.ownerDocument
	const view = document.defaultView
	let held: HTMLElement | null = null
	let place: HTMLElement | null = null
	let opened: { readonly element: HTMLElement; readonly from: HTMLElement } | null = null
	let movedByHand = false
	let waiting = false

	const forget = () => {
		held = null
		place = null
		opened = null
	}
	const restore = () => {
		if (held === null || document.activeElement !== document.body) {
			return
		}
		if (held.isConnected && (held.closest(":disabled") !== null || takesFocus(held))) {
			return
		}
		if (
			opened !== null &&
			!opened.element.isConnected &&
			opened.from.isConnected &&
			takesFocus(opened.from)
		) {
			return
		}
		let next = place?.isConnected === true ? place : main
		while (next !== main && (next.matches(CONTROL) || !takesFocus(next))) {
			next = next.parentElement ?? main
		}
		if (next === main) {
			takesFocus(main)
		}
	}
	const observer = new MutationObserver((records) => {
		if (held === null) {
			return
		}
		for (const record of records) {
			for (const removed of record.removedNodes) {
				if (place !== null && !place.isConnected && removed.contains(place)) {
					place = besides(record)
				}
			}
		}
		if (!waiting && document.activeElement === document.body) {
			waiting = true
			// A page that places the focus itself does so within one frame.
			view?.requestAnimationFrame(() => {
				view.requestAnimationFrame(() => {
					waiting = false
					restore()
				})
			})
		}
	})
	observer.observe(main, { childList: true, subtree: true, attributeFilter: ["disabled"] })

	const listeners = new AbortController()
	const options = { capture: true, signal: listeners.signal }
	document.addEventListener(
		"focusin",
		() => {
			const target = document.activeElement
			const byHand = movedByHand
			movedByHand = false
			if (target === null || !isElement(target) || target === main || !main.contains(target)) {
				forget()
				return
			}
			if (!byHand && held !== target && held?.isConnected === true && held.matches(CONTROL)) {
				opened = { element: target, from: held }
			} else if (opened?.element.isConnected === false) {
				opened = null
			}
			held = target
			place = target
		},
		options,
	)
	document.addEventListener(
		"pointerdown",
		(event) => {
			movedByHand = true
			if (held !== null && !event.composedPath().includes(held)) {
				held = null
				place = null
			}
		},
		options,
	)
	document.addEventListener(
		"click",
		() => {
			movedByHand = false
		},
		options,
	)
	document.addEventListener(
		"keydown",
		({ key }) => {
			movedByHand = key === "Tab"
		},
		options,
	)

	return {
		forget,
		stop: () => {
			observer.disconnect()
			listeners.abort()
		},
	}
}

/** Runs `keepFocus` on the Dashboard's main element. A new page places the focus itself. */
export const KeepFocus = Mount.make(
	"dashboard/KeepFocus",
	{ args: { page: Schema.String } },
	(main: HTMLElement, _args, changes) =>
		Effect.acquireUseRelease(
			Effect.sync(() => keepFocus(main)),
			({ forget }) => Stream.runForEach(changes, () => Effect.sync(forget)),
			({ stop }) => Effect.sync(stop),
		).pipe(Effect.as(Component.noop)),
)
