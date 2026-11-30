import type { SessionStatus } from "@checkfu/sdk/Schemas"

export const pageSearch = (search: { readonly page?: unknown }): { readonly page?: string } =>
	typeof search.page === "string" ? { page: search.page } : {}

// Route search runs in the shared route tree, so it must not load the SDK schemas at runtime.
const SESSION_STATUSES = [
	"idle",
	"running",
	"terminated",
] as const satisfies ReadonlyArray<SessionStatus>

const isSessionStatus = (value: unknown): value is SessionStatus =>
	SESSION_STATUSES.some((status) => status === value)

export interface SessionListSearch {
	readonly page?: string | undefined
	readonly status?: SessionStatus | undefined
}

export const sessionListSearch = (search: {
	readonly page?: unknown
	readonly status?: unknown
}): SessionListSearch => ({
	page: pageSearch(search).page,
	status: isSessionStatus(search.status) ? search.status : undefined,
})
