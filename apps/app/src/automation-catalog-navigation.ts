import type { RunHistoryStatus } from "./automation-run-filter.ts"
import {
	automationDraftPath,
	automationPath,
	automationRunPath,
	automationVersionPath,
} from "./automation-run-path.ts"
import { hrefWith, withAnchor } from "./effect-ui/Navigation.ts"
import { catalogOrigin } from "./catalog-navigation.ts"

export const automationLinks = (id: string, from: string | undefined) => {
	const catalog = catalogOrigin(from, "/automations")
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
		draft: (filter?: RunHistoryStatus, page?: string) =>
			withCatalog(automationDraftPath(id, filter, page)),
		version: (version: string | number, run?: number, filter?: RunHistoryStatus, page?: string) =>
			withCatalog(automationVersionPath(id, version, run, filter, page)),
		run,
		session: (session: string, number: number, filter?: RunHistoryStatus, page?: string) =>
			hrefWith(`/sessions/${encodeURIComponent(session)}`, { from: run(number, filter, page) }),
	}
}
