import { asThisTab } from "./signed-in-key.ts"

/** What a request that got no answer says. */
export const CONNECTION_LOST =
	"The connection was lost before Checkfu answered. Check your connection."

/** A browser reports a lost connection as a `TypeError` in words of its own. */
export const dashboardFetch: typeof globalThis.fetch = async (input, init) => {
	try {
		return await globalThis.fetch(input, await asThisTab(init))
	} catch (error) {
		throw error instanceof TypeError
			? new Error(CONNECTION_LOST, {
					cause: error,
				})
			: error
	}
}
