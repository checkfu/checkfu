import type { RunHistoryStatus } from "./automation-run-filter.ts"
import { automationPath, automationRunPath } from "./automation-run-path.ts"
import { hrefWith, withAnchor } from "./effect-ui/Navigation.ts"
import { returnTo } from "./return-to.ts"

export const automationLinks = (id: string, from: string | undefined) => {
	const href = returnTo(from)
	const catalog = href?.startsWith("/automations?") === true ? href.split("#", 1)[0] : undefined
	const withCatalog = (href: string) =>
		catalog === undefined
			? href
			: `${href}${href.includes("?") ? "&" : "?"}from=${encodeURIComponent(catalog)}`
	const run = (number: number, filter?: RunHistoryStatus, page?: string) =>
		withCatalog(automationRunPath(id, number, filter, page))
	return {
		catalog: catalog === undefined ? "/automations" : withAnchor(catalog, id),
		detail: (filter?: RunHistoryStatus, page?: string) =>
			withCatalog(automationPath(id, filter, page)),
		run,
		session: (session: string, number: number, filter?: RunHistoryStatus, page?: string) =>
			hrefWith(`/sessions/${encodeURIComponent(session)}`, { from: run(number, filter, page) }),
	}
}
