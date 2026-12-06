import { Router } from "effect/ui"
import { BrowserHost, BrowserRouter } from "effect/ui/html"
import { Effect, Layer, Option } from "effect"
import { Dashboard } from "./Dashboard.ts"
import { Navigate, showInvalidInitialRoute } from "./Navigation.ts"
import { DashboardRoute } from "./routes.ts"

const CHUNK_RELOAD_KEY = "checkfu:chunk-reload"
const CHUNK_RELOAD_WINDOW_MS = 30_000

// A dropped connection (a network change, a laptop switching Wi-Fi) fails a page chunk, and the
// browser keeps that failure until the document reloads. Reload once when no unsaved edit holds
// navigation; another failure within the window shows the page's own error instead.
const ReloadOnFailedChunk = Layer.effectDiscard(
	Effect.gen(function* () {
		const router = yield* Router.Router
		const onPreloadError = (event: Event) => {
			const reloaded = Number(sessionStorage.getItem(CHUNK_RELOAD_KEY))
			if (Date.now() - reloaded < CHUNK_RELOAD_WINDOW_MS || router.blocked()) {
				return
			}
			event.preventDefault()
			sessionStorage.setItem(CHUNK_RELOAD_KEY, String(Date.now()))
			location.reload()
		}
		yield* Effect.acquireRelease(
			Effect.sync(() => window.addEventListener("vite:preloadError", onPreloadError)),
			() => Effect.sync(() => window.removeEventListener("vite:preloadError", onPreloadError)),
		)
	}),
)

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
		Layer.merge(ReloadOnFailedChunk),
		Layer.provide(Navigate.browser),
		Layer.provide(BrowserRouter.layer({ routes: DashboardRoute })),
	)
	Effect.runFork(Layer.launch(main).pipe(Effect.catchCause(() => Effect.sync(onLoadError))))
}
