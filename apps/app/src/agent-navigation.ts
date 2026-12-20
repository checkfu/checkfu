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

export const agentChannelsPath = (
	id: string,
	search: { readonly channel?: string; readonly type?: string; readonly from?: string } = {},
) =>
	hrefWith(`/agents/${encodeURIComponent(id)}`, {
		view: "channels",
		channel: search.channel,
		channel_type: search.type,
		from: search.from,
	})

export const agentSuggestionsPath = (id: string, search: { readonly from?: string } = {}) =>
	hrefWith(`/agents/${encodeURIComponent(id)}`, { view: "suggestions", from: search.from })
