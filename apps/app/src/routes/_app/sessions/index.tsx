import { openEffectScreen } from "../../../effect-ui/legacy-handoff.ts"
import { BrowserHost } from "@effect/ui/html"
import { createFileRoute, useRouter } from "@tanstack/react-router"
import { Effect, Layer } from "effect"
import { useCallback } from "react"
import { collectionError } from "../../../effect-ui/Collection.ts"
import { Navigate } from "../../../effect-ui/Navigation.ts"
import { EffectScreen } from "../../../effect-ui/Screen.tsx"
import { sessionListSearch } from "../../../page-search.ts"
import { ListSessions, ReloadSessions, Sessions } from "../../../pages/Sessions.ts"
import { sessionsPage } from "../../../queries.ts"

function SessionsRoute() {
	const { page, status } = Route.useSearch()
	const router = useRouter()
	const mount = useCallback(
		(element: HTMLElement) => {
			const props = {
				...(page === undefined ? {} : { page }),
				...(status === undefined ? {} : { status }),
			}
			const queryClient = router.options.context.queryClient
			return BrowserHost.mount(Sessions, props, element).pipe(
				Layer.provide(
					Layer.mergeAll(
						ReloadSessions.layer,
						Navigate.layer((href, replace) => router.navigate({ href, replace })),
						ListSessions.toLayer((search) =>
							Effect.tryPromise({
								try: () => queryClient.fetchQuery(sessionsPage(search)),
								catch: collectionError,
							}),
						),
					),
				),
			)
		},
		[page, status, router],
	)
	return <EffectScreen mount={mount} />
}

export const Route = createFileRoute("/_app/sessions/")({
	beforeLoad: openEffectScreen,
	validateSearch: sessionListSearch,
	component: import.meta.env.MODE === "test" ? SessionsRoute : () => null,
})
