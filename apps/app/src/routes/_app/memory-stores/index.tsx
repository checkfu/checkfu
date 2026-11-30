import { createFileRoute } from "@tanstack/react-router"
import { CatalogRoute } from "../../../effect-ui/CatalogRoute.tsx"
import { pageSearch } from "../../../page-search.ts"

export const Route = createFileRoute("/_app/memory-stores/")({
	validateSearch: pageSearch,
	component:
		import.meta.env.MODE === "test" ? () => <CatalogRoute kind="memory-stores" /> : () => null,
})
