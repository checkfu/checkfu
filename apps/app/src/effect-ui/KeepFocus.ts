const CONTROL = "a, button, input, select, textarea, summary"

const isElement = (node: Node): node is HTMLElement => node.nodeType === Node.ELEMENT_NODE

const elementFrom = (node: Node | null, step: "nextSibling" | "previousSibling") => {
	let next = node
	while (next !== null && !isElement(next)) {
		next = next[step]
	}
	return next
}

/** Its last row, so that Tab goes on from the end of a list and not from its start. */
const endOf = (element: HTMLElement | null) =>
	[...(element?.querySelectorAll<HTMLElement>("tr, li") ?? [])].at(-1) ?? element

/** The element that stood next to what a mutation removed, else the one that held it. */
const besides = (record: MutationRecord): HTMLElement | null =>
	elementFrom(record.nextSibling, "nextSibling") ??
	endOf(elementFrom(record.previousSibling, "previousSibling")) ??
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
	const restoreSoon = () => {
		if (waiting || document.activeElement !== document.body) {
			return
		}
		waiting = true
		// A page that places the focus itself does so within one frame.
		view?.requestAnimationFrame(() => {
			view.requestAnimationFrame(() => {
				waiting = false
				restore()
			})
		})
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
		// A button that is off keeps its claim: the wait starts once it is on again, with what came of it.
		const off = held.isConnected && held.closest(":disabled") !== null
		if (!off) {
			restoreSoon()
		}
	})
	observer.observe(main, { childList: true, subtree: true, attributeFilter: ["disabled"] })

	const follow = () => {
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
	}
	follow()

	const listeners = new AbortController()
	const options = { capture: true, signal: listeners.signal }
	document.addEventListener("focusin", follow, options)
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
		/** On a new page, `main` takes the focus that went away with the old one, unless the page places it. */
		arrive: () => {
			held = main
			place = main
			opened = null
			restoreSoon()
		},
		stop: () => {
			observer.disconnect()
			listeners.abort()
		},
	}
}
