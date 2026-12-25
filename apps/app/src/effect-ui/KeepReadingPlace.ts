import { Component, Mount } from "effect/ui"
import { Effect, Stream } from "effect"

/**
 * Keeps the row a person reads where it is on the screen when the button in this element adds
 * earlier rows to the list that follows it.
 *
 * The browser holds the focused button in place instead, and holds nothing at the top of a page.
 */
export const KeepReadingPlace = Mount.make(
	"dashboard/KeepReadingPlace",
	{},
	(element: HTMLElement) =>
		Effect.acquireUseRelease(
			Effect.sync(() => {
				const view = element.ownerDocument.defaultView
				const listeners = new AbortController()
				let read: { readonly row: Element; readonly first: Element | null } | null = null
				let top = 0
				const measure = () => {
					top = read?.row.getBoundingClientRect().top ?? 0
				}
				const observer = new MutationObserver(() => {
					if (read === null || element.nextElementSibling?.firstElementChild === read.first) {
						return
					}
					const { row } = read
					read = null
					observer.disconnect()
					if (row.isConnected) {
						view?.scrollBy({ top: row.getBoundingClientRect().top - top, behavior: "instant" })
					}
				})
				element.addEventListener(
					"click",
					() => {
						const list = element.nextElementSibling
						const row = [...(list?.children ?? [])].find(
							(child) => child.getBoundingClientRect().bottom > 0,
						)
						observer.disconnect()
						if (list !== null && row !== undefined) {
							read = { row, first: list.firstElementChild }
							measure()
							observer.observe(list, { childList: true })
						}
					},
					{ signal: listeners.signal },
				)
				view?.addEventListener("scroll", measure, { passive: true, signal: listeners.signal })
				return () => {
					observer.disconnect()
					listeners.abort()
				}
			}),
			() => Stream.runDrain(Stream.never),
			(stop) => Effect.sync(stop),
		).pipe(Effect.as(Component.noop)),
)
