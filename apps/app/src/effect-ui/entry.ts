import { Router } from "effect/ui"
import { BrowserHost, BrowserRouter, HtmlScheduler } from "effect/ui/html"
import { Effect, Layer, Option, Scheduler } from "effect"
import { dashboardFetch } from "../dashboard-fetch.ts"
import { Dashboard } from "./Dashboard.ts"
import { Navigate, showInvalidInitialRoute } from "./Navigation.ts"
import { DashboardRoute } from "./routes.ts"

const UNSPLIT_OPERATIONS = 512

// The browser's scheduler pauses work once a task has run for 5 ms, on a busy page also while the
// services of a form that is already drawn are built. An edit made then could not hold a navigation
// yet and was lost, so no fiber is paused before it has done this much.
const browserScheduler = () => {
	const scheduler = HtmlScheduler.make()
	return Scheduler.Scheduler.of({
		executionMode: scheduler.executionMode,
		shouldYield: (fiber) =>
			fiber.currentOpCount >= UNSPLIT_OPERATIONS && scheduler.shouldYield(fiber),
		makeDispatcher: () => scheduler.makeDispatcher(),
	})
}

const CHUNK_RELOAD_KEY = "checkfu:chunk-reload"
const CHUNK_RELOAD_WINDOW_MS = 30_000
const SETTLED_CONNECTION_MS = 1000

// Forms that hold no navigation can hold text too.
const holdsText = () =>
	[
		...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
			"input:not([type=checkbox], [type=radio]), textarea",
		),
	].some(({ value }) => value !== "")

// A dropped connection (a network change, a laptop switching Wi-Fi) fails a page chunk, and the
// browser keeps that failure until the document reloads. Reload once when no unsaved edit holds
// navigation; another failure within the window shows the page's own error instead. While the
// browser is offline a reload would put its own error page in the dashboard's place, so it waits
// until the connection has settled and the server answers. It then leaves typed text alone.
const ReloadOnFailedChunk = Layer.effectDiscard(
	Effect.gen(function* () {
		const router = yield* Router.Router
		const reload = () => {
			const reloaded = Number(sessionStorage.getItem(CHUNK_RELOAD_KEY))
			if (Date.now() - reloaded < CHUNK_RELOAD_WINDOW_MS || router.blocked()) {
				return false
			}
			sessionStorage.setItem(CHUNK_RELOAD_KEY, String(Date.now()))
			location.reload()
			return true
		}
		const onOnline = () => {
			setTimeout(() => {
				void dashboardFetch("/auth/session").then(
					() => {
						if (navigator.onLine && !holdsText()) {
							reload()
						}
					},
					() => undefined,
				)
			}, SETTLED_CONNECTION_MS)
		}
		const onPreloadError = (event: Event) => {
			if (!navigator.onLine) {
				window.addEventListener("online", onOnline)
			} else if (reload()) {
				event.preventDefault()
			}
		}
		yield* Effect.acquireRelease(
			Effect.sync(() => window.addEventListener("vite:preloadError", onPreloadError)),
			() =>
				Effect.sync(() => {
					window.removeEventListener("vite:preloadError", onPreloadError)
					window.removeEventListener("online", onOnline)
				}),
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
	Effect.runFork(
		Layer.launch(main).pipe(
			Effect.catchCause(() => Effect.sync(onLoadError)),
			Effect.provideService(Scheduler.Scheduler, browserScheduler()),
		),
	)
}
