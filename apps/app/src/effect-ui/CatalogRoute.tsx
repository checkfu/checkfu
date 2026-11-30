import { BrowserHost } from "@effect/ui/html"
import { useRouter, useSearch } from "@tanstack/react-router"
import { Layer } from "effect"
import { useCallback } from "react"
import { Catalog } from "../pages/Catalog.ts"
import type { CatalogKind } from "../pages/Catalog.ts"
import { catalogQueries } from "./catalog-queries.ts"
import { Navigate } from "./Navigation.ts"
import { EffectScreen } from "./Screen.tsx"

export function CatalogRoute({ kind }: { readonly kind: CatalogKind }) {
	const router = useRouter()
	const page = useSearch({ strict: false, select: (search) => search.page })
	const mount = useCallback(
		(element: HTMLElement) =>
			BrowserHost.mount(Catalog, page === undefined ? { kind } : { kind, page }, element).pipe(
				Layer.provide(
					Layer.mergeAll(
						Navigate.layer((href, replace) => router.navigate({ href, replace })),
						catalogQueries(router.options.context.queryClient),
					),
				),
			),
		[kind, page, router],
	)
	return <EffectScreen mount={mount} />
}
