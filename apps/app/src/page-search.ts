import { SessionStatus } from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"

export const pageSearch = (search: { readonly page?: unknown }): { readonly page?: string } =>
	typeof search.page === "string" ? { page: search.page } : {}

const isSessionStatus = Schema.is(SessionStatus)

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
