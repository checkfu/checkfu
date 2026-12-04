interface ArtifactSearch {
	readonly version?: number
	readonly path?: string
}

export const artifactSearch = (search: {
	readonly version?: unknown
	readonly path?: unknown
}): ArtifactSearch => ({
	...(typeof search.version === "number" &&
	Number.isSafeInteger(search.version) &&
	search.version >= 1
		? { version: search.version }
		: {}),
	...(typeof search.path === "string" && search.path !== "" ? { path: search.path } : {}),
})
