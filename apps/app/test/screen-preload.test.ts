// @vitest-environment happy-dom
import { expect, it } from "vitest"
import { preloadScreens } from "../src/effect-ui/ScreenPreload.ts"
import { screenModules } from "../src/effect-ui/CoreDashboard.ts"

// What Vite does when a chunk fails to load: it tells the window, and the entry's handler reloads.
const failing = (): typeof screenModules => {
	const fail = () => {
		window.dispatchEvent(new Event("vite:preloadError", { cancelable: true }))
		return Promise.reject(new Error("Failed to fetch dynamically imported module"))
	}
	return { ...screenModules, vaults: fail }
}

it("does not let a failed preload reach the handler that reloads the page, and asks again later", async () => {
	const heard: Array<Event> = []
	const reload = (event: Event) => heard.push(event)
	window.addEventListener("vite:preloadError", reload)
	try {
		await preloadScreens("/vaults", failing())
		expect(heard).toHaveLength(0)
		// A failure that is not a preload's is the handler's.
		window.dispatchEvent(new Event("vite:preloadError", { cancelable: true }))
		expect(heard).toHaveLength(1)
	} finally {
		window.removeEventListener("vite:preloadError", reload)
	}
})
