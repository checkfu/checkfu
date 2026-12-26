import { dashboardFetch } from "./dashboard-fetch.ts"
import { changeKey, loadAfresh } from "./signed-in-key.ts"

declare global {
	interface Window {
		/** The answer to the first question of the session, asked by the page's first script. */
		checkfuSession?: Promise<Response> | undefined
	}
}

/** Whether the dashboard's session is good. The first check uses the answer already on its way; every later one asks again. */
export const signedIn = async (): Promise<boolean> => {
	const answer = window.checkfuSession ?? dashboardFetch("/auth/session")
	window.checkfuSession = undefined
	const response = await answer
	if (response.status !== 401 && !response.ok) {
		throw new Error(`Could not reach the dashboard (${response.status}).`)
	}
	if (response.ok && !changeKey(response, false)) {
		return loadAfresh()
	}
	return response.ok
}
