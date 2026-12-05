import { readAutomationRunNumber } from "./automation-run-number.ts"
import { hrefWith } from "./effect-ui/Navigation.ts"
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
		review,
		turn,
	}: {
		details?: boolean | undefined
		from?: string | undefined
		review?: string | undefined
		turn?: number | undefined
	},
) => {
	const href = hrefWith(`/sessions/${encodeURIComponent(id)}`, {
		details: details === true ? "true" : undefined,
		from,
		review,
		turn,
	})
	return turn === undefined ? href : `${href}#session-turn-${turn}`
}

export const readSessionTurn = (raw: string | undefined): number | undefined => {
	const turn = Number(raw)
	return raw !== undefined && /^[1-9][0-9]*$/u.test(raw) && Number.isSafeInteger(turn)
		? turn
		: undefined
}

const runPath = /^\/automations\/[^/?#]+\/runs\/([1-9][0-9]*)(?:\?[^#]*)?$/u

export const sessionOrigin = (from: string | undefined) => {
	const href = returnTo(from)
	if (href === "/sessions" || href?.startsWith("/sessions?") === true) {
		return { href, label: "Sessions" }
	}
	if (href === "/files" || href?.startsWith("/files?") === true) {
		return { href, label: "Files" }
	}
	if (href === undefined) {
		return undefined
	}
	const agentSearch = /^\/agents\/[^/?#]+\?([^#]+)$/u.exec(href)?.[1]
	if (agentSearch !== undefined && new URLSearchParams(agentSearch).get("view") === "sessions") {
		return { href, label: "Agent sessions" }
	}
	const match = runPath.exec(href)?.[1]
	return match !== undefined && readAutomationRunNumber(match) !== undefined
		? { href, label: `Run #${match}` }
		: undefined
}
