import { Router } from "@effect/ui"
import { BrowserHost, BrowserRouter } from "@effect/ui/html"
import { Effect, Layer, Option } from "effect"
import { Dashboard } from "./Dashboard.ts"
import { Navigate } from "./Navigation.ts"
import { DashboardRoute } from "./routes.ts"

export const start = (element: HTMLElement, onLoadError: () => void) => {
	const { pathname, search, hash } = window.location
	if (Option.isNone(DashboardRoute.parse(pathname + search + hash))) {
		const heading = document.createElement("h1")
		heading.textContent = "Page not found"
		const sessions = document.createElement("a")
		sessions.href = "/sessions"
		sessions.textContent = "Open Sessions"
		element.replaceChildren(heading, sessions)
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
