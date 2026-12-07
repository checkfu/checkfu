import { readAutomationRunNumber } from "./automation-run-number.ts"
import { hrefWith, withAnchor } from "./effect-ui/Navigation.ts"
import type { SessionListSearch } from "./page-search.ts"
import { returnTo } from "./return-to.ts"

type SessionFilters = {
	readonly [K in "page" | "status" | "title" | "include_archived"]?:
		| SessionListSearch[K]
		| undefined
}

export const agentSessionsPath = (
	id: string,
	version: number | undefined,
	{ status, title, page, include_archived }: SessionFilters = {},
) =>
	hrefWith(`/agents/${encodeURIComponent(id)}`, {
		version,
		view: "sessions",
		status,
		title,
		page,
		include_archived,
	})

export const sessionPath = (
	id: string,
	{
		details,
		from,
		request,
		review,
		tool,
		turn,
	}: {
		details?: boolean | undefined
		from?: string | undefined
		request?: number | undefined
		review?: string | undefined
		tool?: number | undefined
		turn?: number | undefined
	},
) => {
	const href = hrefWith(`/sessions/${encodeURIComponent(id)}`, {
		details: details === true ? "true" : undefined,
		from,
		review,
		tool,
		turn,
		request: turn === undefined ? undefined : request,
	})
	if (tool !== undefined) {
		return withAnchor(href, sessionToolAnchor(tool))
	}
	if (turn === undefined) {
		return href
	}
	return request === undefined
		? `${href}#session-turn-${turn}`
		: `${href}#${sessionRequestAnchor(request)}`
}

export const sessionToolAnchor = (seq: number) => `session-tool-${seq}`
export const sessionRequestAnchor = (seq: number) => `session-request-${seq}`
export const sessionHistoryAnchor = (id: string) => `session-history-${id}`

export const readSessionPosition = (raw: string | undefined): number | undefined => {
	const position = Number(raw)
	return raw !== undefined && /^[1-9][0-9]*$/u.test(raw) && Number.isSafeInteger(position)
		? position
		: undefined
}

const runPath =
	/^\/automations\/[^/?#]+\/runs\/([1-9][0-9]*)(?:\?[^#]*)?(?:#run-step-[1-9][0-9]*)?$/u

export const sessionOrigin = (from: string | undefined, sessionId?: string) => {
	const href = returnTo(from)
	const historyLink = (href: string) =>
		sessionId === undefined ? href : withAnchor(href, sessionHistoryAnchor(sessionId))
	if (href === "/sessions" || href?.startsWith("/sessions?") === true) {
		return { href: historyLink(href), label: "Sessions" }
	}
	if (href === "/files" || href?.startsWith("/files?") === true) {
		return { href, label: "Files" }
	}
	if (href === undefined) {
		return undefined
	}
	const agentSearch = /^\/agents\/[^/?#]+\?([^#]+)$/u.exec(href)?.[1]
	if (agentSearch !== undefined && new URLSearchParams(agentSearch).get("view") === "sessions") {
		return { href: historyLink(href), label: "Agent sessions" }
	}
	const match = runPath.exec(href)?.[1]
	return match !== undefined && readAutomationRunNumber(match) !== undefined
		? { href, label: `Run #${match}` }
		: undefined
}
