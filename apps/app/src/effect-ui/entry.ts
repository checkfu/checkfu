import { Router } from "effect/ui"
import { BrowserHost, BrowserRouter } from "effect/ui/html"
import { Effect, Layer, Option } from "effect"
import { Dashboard } from "./Dashboard.ts"
import { Navigate, showInvalidInitialRoute } from "./Navigation.ts"
import { DashboardRoute } from "./routes.ts"

export const start = (element: HTMLElement, onLoadError: () => void) => {
	if (showInvalidInitialRoute(element, (href) => Option.isSome(DashboardRoute.parse(href)))) {
		return
	}
	element.replaceChildren()
	const main = BrowserHost.mount(
		Dashboard,
		Router.props(DashboardRoute).pipe(
			Effect.map(({ route }) => ({
				route,
				theme: document.documentElement.classList.contains("dark")
					? ("dark" as const)
					: ("light" as const),
			})),
		),
		element,
	).pipe(
		Layer.provide(Navigate.browser),
		Layer.provide(BrowserRouter.layer({ routes: DashboardRoute })),
	)
	Effect.runFork(Layer.launch(main).pipe(Effect.catchCause(() => Effect.sync(onLoadError))))
}
