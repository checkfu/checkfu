import { createFileRoute } from "@tanstack/react-router"
import { sessionsPage } from "../../../queries.ts"
import { sessionListSearch } from "../../../page-search.ts"
import { SessionsPage } from "../../../pages/sessions.tsx"

export const Route = createFileRoute("/_app/sessions/")({
	validateSearch: sessionListSearch,
	loaderDeps: ({ search }) => search,
	loader: ({ context, deps }) => context.queryClient.ensureQueryData(sessionsPage(deps)),
	component: SessionsPage,
})
