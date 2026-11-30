import { BrowserHost } from "@effect/ui/html"
import { useRouter, useSearch } from "@tanstack/react-router"
import { Layer } from "effect"
import { useCallback } from "react"
import { Catalog } from "../pages/Catalog.ts"
import type { CatalogKind } from "../pages/Catalog.ts"
import {
	agentsPage,
	artifactsPage,
	automationsPage,
	environmentsPage,
	memoryStoresPage,
	vaultsPage,
} from "../queries.ts"
import { catalogQueries } from "./catalog-queries.ts"
import { Navigate } from "./Navigation.ts"
import { EffectScreen } from "./Screen.tsx"

export function CatalogRoute({ kind }: { readonly kind: CatalogKind }) {
	const router = useRouter()
	const page = useSearch({ strict: false, select: (search) => search.page })
	const mount = useCallback(
		(element: HTMLElement) => {
			const client = router.options.context.queryClient
			return BrowserHost.mount(
				Catalog,
				page === undefined ? { kind } : { kind, page },
				element,
			).pipe(
				Layer.provide(
					Layer.mergeAll(
						Navigate.layer((href, replace) => router.navigate({ href, replace })),
						catalogQueries({
							agents: (page) => client.fetchQuery(agentsPage(page)),
							environments: (page) => client.fetchQuery(environmentsPage(page)),
							automations: (page) => client.fetchQuery(automationsPage(page)),
							artifacts: (page) => client.fetchQuery(artifactsPage(page)),
							vaults: (page) => client.fetchQuery(vaultsPage(page)),
							"memory-stores": (page) => client.fetchQuery(memoryStoresPage(page)),
						}),
					),
				),
			)
		},
		[kind, page, router],
	)
	return <EffectScreen mount={mount} />
}
