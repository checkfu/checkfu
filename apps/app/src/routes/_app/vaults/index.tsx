import { createFileRoute } from "@tanstack/react-router"
import { openEffectScreen } from "../../../effect-ui/legacy-handoff.ts"
import { pageSearch } from "../../../page-search.ts"

export const Route = createFileRoute("/_app/vaults/")({
	beforeLoad: openEffectScreen,
	validateSearch: pageSearch,
	component: () => null,
})
