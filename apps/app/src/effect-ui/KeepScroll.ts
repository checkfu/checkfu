interface Place {
	readonly top: number
	readonly href: string | null
}

/**
 * Brings Back and Forward to where a page was left: how far it was scrolled, and the link that was
 * followed from it.
 *
 * The router restores the scroll as soon as it moves. The page is still concealed then, until its
 * session is confirmed, and too short to scroll. So this waits for the page's content, and gives up
 * once the person does anything.
 */
export const keepScroll = (main: HTMLElement) => {
	const document = main.ownerDocument
	const view = document.defaultView
	const places = new Map<string, Place>()
	let wanted: Place | null = null

	/** Unknown in a browser without the Navigation API, where the router's own restore is all there is. */
	const entry = () => view?.navigation?.currentEntry?.key
	const giveUp = () => {
		wanted = null
		observer.disconnect()
	}
	const comeBack = () => {
		if (wanted === null || view === null || main.querySelector(".page-skeleton") !== null) {
			return
		}
		const { top, href } = wanted
		if (document.documentElement.scrollHeight - view.innerHeight < Math.floor(top)) {
			return
		}
		giveUp()
		view.scrollTo(0, top)
		if (document.activeElement === document.body || document.activeElement === main) {
			;[...main.querySelectorAll("a")]
				.find((link) => link.getAttribute("href") === href)
				?.focus({ preventScroll: true })
		}
	}
	const observer = new MutationObserver(comeBack)

	const listeners = new AbortController()
	const options = { capture: true, passive: true, signal: listeners.signal }
	for (const type of ["pointerdown", "wheel", "touchstart", "keydown"]) {
		document.addEventListener(type, giveUp, options)
	}
	document.addEventListener(
		"click",
		(event) => {
			const path = event.composedPath()
			const link = [...document.links].find((candidate) => path.includes(candidate))
			const key = entry()
			if (link !== undefined && view !== null && key !== undefined) {
				places.set(key, {
					top: view.scrollY,
					href: main.contains(link) ? link.getAttribute("href") : null,
				})
			}
		},
		options,
	)
	view?.addEventListener(
		"popstate",
		() => {
			giveUp()
			wanted = places.get(entry() ?? "") ?? null
			// By the next frame the page that is left has made room.
			view.requestAnimationFrame(() => {
				if (wanted !== null) {
					observer.observe(main, { childList: true, subtree: true })
					comeBack()
				}
			})
		},
		options,
	)

	return () => {
		giveUp()
		listeners.abort()
	}
}
