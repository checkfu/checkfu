import { readAutomationRunNumber } from "./automation-run-path.ts"
import { hrefWith } from "./effect-ui/Navigation.ts"
import type { SessionListSearch } from "./page-search.ts"
import { returnTo } from "./return-to.ts"

type SessionFilters = {
	readonly [K in "page" | "status" | "title"]?: SessionListSearch[K] | undefined
}

export const agentSessionsPath = (
	id: string,
	version: number | undefined,
	{ status, title, page }: SessionFilters = {},
) =>
	hrefWith(`/agents/${encodeURIComponent(id)}`, { version, view: "sessions", status, title, page })

const runPath = /^\/automations\/[^/?#]+\/runs\/([1-9][0-9]*)(?:\?[^#]*)?$/u

export const sessionOrigin = (from: string | undefined) => {
	const href = returnTo(from)
	if (href === "/sessions" || href?.startsWith("/sessions?") === true) {
		return { href, label: "Sessions" }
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
