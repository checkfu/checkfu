/** One tracker per automatic scan. Only an explicit end of the list proves a resource is absent. */
export const pageCursor = (first?: string) => {
	const seen = new Set(first === undefined ? [] : [first])
	return (next: string | null) => {
		if (next !== null) {
			if (next.trim() === "" || seen.has(next)) {
				throw new Error("The server returned a blank or repeated page token. Try again.")
			}
			seen.add(next)
		}
		return next
	}
}
