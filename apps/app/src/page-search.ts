import { MAX_QUERY_INTEGER, MAX_TITLE_LENGTH } from "@checkfu/sdk/Limits"
import type { SessionStatus } from "@checkfu/sdk/Schemas"

const pageSearch = (search: { readonly page?: unknown }): { readonly page?: string } =>
	typeof search.page === "string" ? { page: search.page } : {}

// Route search runs in the route parser, so it must not load the SDK schemas at runtime.
type SessionStatusFilter = SessionStatus | "waiting"

const isSessionStatusFilter = (value: unknown): value is SessionStatusFilter =>
	value === "idle" || value === "running" || value === "terminated" || value === "waiting"

export type SessionListSearch = {
	readonly page?: string
	readonly status?: SessionStatusFilter
	readonly agent?: string
	readonly agent_version?: number
	readonly title?: string
}

export const sessionListSearch = (search: {
	readonly page?: unknown
	readonly status?: unknown
	readonly agent?: unknown
	readonly agent_version?: unknown
	readonly title?: unknown
}): SessionListSearch => {
	const id = search.agent
	const title = typeof search.title === "string" ? search.title.trim() : ""
	const version =
		typeof search.agent_version === "string" ? Number(search.agent_version) : Number.NaN
	return {
		...pageSearch(search),
		...(title !== "" && title.length <= MAX_TITLE_LENGTH ? { title } : {}),
		...(isSessionStatusFilter(search.status) ? { status: search.status } : {}),
		...(typeof id === "string" && id.length > 0
			? {
					agent: id,
					...(Number.isSafeInteger(version) && version >= 1 && version <= MAX_QUERY_INTEGER
						? { agent_version: version }
						: {}),
				}
			: {}),
	}
}

export const readRouteNumber = (raw: string | undefined): number | undefined => {
	if (raw === undefined) {
		return undefined
	}
	try {
		const value: unknown = JSON.parse(raw)
		return typeof value === "number" ? value : undefined
	} catch {
		return undefined
	}
}

export interface ArtifactSearch {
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
