import { DASHBOARD_KEY_HEADER } from "../tab-key.ts"
import { visitWithKey } from "../src/signed-in-key.ts"
import { Router } from "effect/ui"
import { BrowserHost } from "effect/ui/html"
import { within } from "@testing-library/dom"
import { Effect, Exit, Layer, Scheduler, Scope } from "effect"
import { afterEach, vi } from "vitest"
import { Navigate } from "../src/effect-ui/Navigation.ts"
import { DashboardRoute } from "../src/effect-ui/routes.ts"

export interface Request {
	readonly method: string
	readonly path: string
	readonly body: unknown
	readonly headers: Headers
}

interface ApiReply {
	readonly status?: number
	readonly body: unknown
	readonly headers?: HeadersInit
}

export const signedInKey = { [DASHBOARD_KEY_HEADER]: "fixture-key-name" }

export const stubApi = (
	reply: (request: Request) => ApiReply | Promise<ApiReply>,
): ReadonlyArray<Request> => {
	const sent: Array<Request> = []
	// A page mounted on its own has no Dashboard around it that asked for the session.
	visitWithKey(new Response(null, { headers: signedInKey }))
	vi.stubGlobal("fetch", async (path: string, init: RequestInit = {}) => {
		const sentBody: unknown = typeof init.body === "string" ? JSON.parse(init.body) : undefined
		const request = {
			method: init.method ?? "GET",
			path,
			body: sentBody,
			headers: new Headers(init.headers),
		}
		sent.push(request)
		const { status = 200, body, headers } = await reply(request)
		const replyHeaders = new Headers(headers)
		replyHeaders.set("content-type", "application/json")
		if (path === "/auth/session" || path === "/auth/sign-in") {
			replyHeaders.set(DASHBOARD_KEY_HEADER, signedInKey[DASHBOARD_KEY_HEADER])
		}
		if (status >= 500) {
			// Pages show this failure at once; dashboard-fetch.test.ts covers the repeated read.
			replyHeaders.set("x-should-retry", "false")
		}
		return new Response(status === 204 ? null : JSON.stringify(body), {
			status,
			headers: replyHeaders,
		})
	})
	return sent
}

const mounts = new Set<() => Promise<void>>()

afterEach(async () => {
	for (const unmount of mounts) {
		await unmount()
	}
})

export const mountView = async <A>(
	url: string,
	mount: (
		container: HTMLElement,
	) => Effect.Effect<A, never, Router.Router | Navigate | Scope.Scope>,
) => {
	const container = document.createElement("div")
	const scope = Scope.makeUnsafe()
	document.body.append(container)
	const unmount = async () => {
		if (mounts.delete(unmount)) {
			await Effect.runPromise(Scope.close(scope, Exit.void))
			container.remove()
		}
	}
	mounts.add(unmount)
	try {
		const history = Router.memoryHistory(url)
		const routes = Router.memory({ routes: DashboardRoute, history })
		const services = Navigate.browser.pipe(Layer.provideMerge(routes))
		const { router, root } = await Effect.runPromise(
			Effect.gen(function* () {
				const context = yield* Layer.build(services)
				return yield* Effect.gen(function* () {
					const router = yield* Router.Router
					const root = yield* mount(container)
					return { router, root }
				}).pipe(Effect.provideContext(context))
			}).pipe(
				Effect.provideService(Scope.Scope, scope),
				Effect.provideService(Scheduler.Scheduler, new Scheduler.MixedScheduler("sync")),
			),
		)
		return {
			...within(container),
			container,
			root,
			router,
			location: router.location,
			navigate: (href: string) => Effect.runPromise(router.navigate(href)),
			back: () => Effect.runPromise(router.back),
			unmount,
		}
	} catch (error) {
		await unmount()
		throw error
	}
}

export const mountRoute = async (url: string) => {
	const { Dashboard } = await import("../src/effect-ui/Dashboard.ts")
	const props = Router.props(DashboardRoute).pipe(
		Effect.map(({ route }) => ({ route, theme: "light" as const })),
	)
	return mountView(url, (container) => BrowserHost.mountEffect(Dashboard, props, container))
}

export const flush = async <A>(work: () => A): Promise<void> => {
	await work()
	for (let round = 0; round < 10; round++) {
		await Promise.resolve()
	}
}

export const settle = async (): Promise<void> => {
	for (let round = 0; round < 10; round++) {
		await new Promise<void>((resolve) => {
			setTimeout(resolve, 0)
		})
	}
}

export const refreshFromVisibility = async () => {
	const restore = Object.getOwnPropertyDescriptor(document, "visibilityState")
	try {
		for (const value of ["hidden", "visible"]) {
			Object.defineProperty(document, "visibilityState", { configurable: true, value })
			document.dispatchEvent(new Event("visibilitychange"))
		}
		await settle()
	} finally {
		if (restore === undefined) {
			Reflect.deleteProperty(document, "visibilityState")
		} else {
			Object.defineProperty(document, "visibilityState", restore)
		}
	}
}

export const type = async (
	element: HTMLInputElement | HTMLTextAreaElement | null,
	value: string,
): Promise<void> => {
	if (element === null) {
		throw new Error("No such field.")
	}
	element.value = value
	element.dispatchEvent(new Event("input", { bubbles: true }))
	await settle()
}

export const choose = async (element: HTMLSelectElement | null, value: string): Promise<void> => {
	if (element === null) {
		throw new Error("No such field.")
	}
	element.value = value
	element.dispatchEvent(new Event("change", { bubbles: true }))
	await settle()
}

export const button = (container: HTMLElement, text: string): HTMLButtonElement => {
	const found = [...container.querySelectorAll("button")].find(
		(candidate) => candidate.textContent?.trim() === text,
	)
	if (found === undefined) {
		throw new Error(`No button "${text}" in: ${container.textContent ?? ""}`)
	}
	return found
}

export const click = async (element: HTMLElement): Promise<void> => {
	element.click()
	await settle()
}

/** Moves to a control with Tab and activates it, as a person without a mouse does. */
export const press = async (element: HTMLElement): Promise<void> => {
	const from = document.activeElement ?? document.body
	from.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }))
	element.focus()
	element.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
	await click(element)
}

export const submit = async (form: HTMLFormElement | null | undefined): Promise<void> => {
	if (form === null || form === undefined) {
		throw new Error("No such form.")
	}
	form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }))
	await settle()
}
