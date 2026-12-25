/** A browser reports a lost connection as a `TypeError` in words of its own. */
export const dashboardFetch: typeof globalThis.fetch = async (input, init) => {
	try {
		return await globalThis.fetch(input, init)
	} catch (error) {
		throw error instanceof TypeError
			? new Error("The connection was lost before Checkfu answered. Check your connection.", {
					cause: error,
				})
			: error
	}
}
