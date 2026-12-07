import { hrefWith } from "./effect-ui/Navigation.ts"
import type { SessionListSearch } from "./page-search.ts"

type SessionFilters = {
	readonly [K in "page" | "status" | "title" | "include_archived"]?:
		| SessionListSearch[K]
		| undefined
} & { readonly from?: string | undefined }

export const agentSessionsPath = (
	id: string,
	version: number | undefined,
	{ status, title, page, include_archived, from }: SessionFilters = {},
) =>
	hrefWith(`/agents/${encodeURIComponent(id)}`, {
		version,
		view: "sessions",
		status,
		title,
		page,
		include_archived,
		from,
	})
