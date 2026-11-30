import { createFileRoute } from "@tanstack/react-router"
import { pageSearch } from "../../../page-search.ts"

export const Route = createFileRoute("/_app/vaults/")({
	validateSearch: pageSearch,
	component: () => null,
})
