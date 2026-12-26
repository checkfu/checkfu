import { dashboardFetch } from "./dashboard-fetch.ts"
import { loadAfresh, visitWithKey } from "./signed-in-key.ts"

declare global {
	interface Window {
		/** The answer to the first question of the session, asked by the page's first script. */
		checkfuSession?: Promise<Response> | undefined
	}
}

let checkedAddress: string | undefined
let returns = 0
let checkedReturns = 0

document.addEventListener("visibilitychange", () => {
	if (document.visibilityState === "visible") {
		returns += 1
	}
})

/**
 * Whether the dashboard's session is good. The first check uses the answer already on its way; every
 * later one asks again. A new address and a return to the tab load it afresh for another key. The end of
 * an operation or a draft does not: what the page says about it stays readable, and the Worker refuses
 * what the page then sends. A return counts until a check that was asked after it has succeeded.
 */
export const signedIn = async (): Promise<boolean> => {
	const address = location.pathname
	const asked = returns
	const answer = window.checkfuSession ?? dashboardFetch("/auth/session")
	window.checkfuSession = undefined
	const response = await answer
	if (response.status !== 401 && !response.ok) {
		throw new Error(`Could not reach the dashboard (${response.status}).`)
	}
	// An answer for an address the tab has left says nothing about the page it shows now.
	if (response.ok && address === location.pathname) {
		const stayed = address === checkedAddress && returns === checkedReturns
		checkedAddress = address
		checkedReturns = asked
		if (!stayed && !visitWithKey(response)) {
			return loadAfresh()
		}
	}
	return response.ok
}
