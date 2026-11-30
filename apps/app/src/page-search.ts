import type { SessionStatus } from "@checkfu/sdk/Schemas"

export const pageSearch = (search: { readonly page?: unknown }): { readonly page?: string } =>
	typeof search.page === "string" ? { page: search.page } : {}

const sessionStatuses = { idle: true, running: true, terminated: true } satisfies Record<
	SessionStatus,
	true
>
const isSessionStatus = (value: unknown): value is SessionStatus =>
	typeof value === "string" && Object.hasOwn(sessionStatuses, value)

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
