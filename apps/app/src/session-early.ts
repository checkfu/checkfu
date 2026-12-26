import { dashboardFetch } from "./dashboard-fetch.ts"
import { loadAfresh, visitWithKey } from "./signed-in-key.ts"

declare global {
	interface Window {
		/** The answer to the first question of the session, asked by the page's first script. */
		checkfuSession?: Promise<Response> | undefined
	}
}

let checkedVisit = -1
let checkedAddress: string | undefined

/**
 * Whether the dashboard's session is good. The first check uses the answer already on its way; every
 * later one asks again. A new address and a return to the tab load it afresh for another key. A new
 * visit of the same address is only the end of an operation or a draft: what the page says about it
 * stays readable, and the Worker refuses what the page then sends.
 */
export const signedIn = async (visit: number): Promise<boolean> => {
	const address = location.pathname
	const answer = window.checkfuSession ?? dashboardFetch("/auth/session")
	window.checkfuSession = undefined
	const response = await answer
	if (response.status !== 401 && !response.ok) {
		throw new Error(`Could not reach the dashboard (${response.status}).`)
	}
	if (response.ok && visit >= checkedVisit) {
		const ended = visit > checkedVisit && address === checkedAddress
		checkedVisit = visit
		checkedAddress = address
		if (!ended && !visitWithKey(response)) {
			return loadAfresh()
		}
	}
	return response.ok
}
