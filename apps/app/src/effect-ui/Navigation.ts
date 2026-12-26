import { Command, Router, Subscription } from "effect/ui"
import type { Html } from "effect/ui/html"
import { Context, Effect, Exit, Schema, Scope } from "effect"

export const DraftDiscard = Schema.NullOr(Schema.Union([Schema.Literal("close"), Router.Attempt]))

let guards = 0
const guardWatchers = new Set<(held: boolean) => void>()
const guardDrafts = (change: 1 | -1) => {
	guards += change
	for (const watch of guardWatchers) {
		watch(guards > 0)
	}
}

/** Tells whether the page holds a draft that no navigation may drop. */
export const watchDrafts = <Message>(toMessage: (held: boolean) => Message) =>
	Subscription.direct<typeof toMessage, Message>(
		"dashboard/WatchDrafts",
		null,
		toMessage,
		(_context, controls) => {
			const watch = (held: boolean) => controls.enter((latest) => controls.emit(latest(held)))
			guardWatchers.add(watch)
			return () => guardWatchers.delete(watch)
		},
	)

// Apply the blocker with the form update so a quick navigation sees the edit.
export const blockDraftNavigation = <Message>(
	key: string,
	toMessage: (attempt: Router.Attempt) => Message,
) =>
	Subscription.direct<typeof toMessage, Message, Router.Router>(
		"dashboard/BlockDraftNavigation",
		key,
		toMessage,
		(context, controls) => {
			const router = Context.get(context, Router.Router)
			const scope = Scope.makeUnsafe()
			Effect.runSync(
				Scope.provide(scope)(
					router.block(key, (attempt) =>
						controls.enter((latest) => controls.emit(latest(attempt))),
					),
				),
			)
			guardDrafts(1)
			return () => {
				guardDrafts(-1)
				Effect.runSync(Scope.close(scope, Exit.void))
			}
		},
	)

export class Navigate extends Command.Service<Navigate>()("dashboard/Navigate", {
	args: { href: Schema.String, replace: Schema.optionalKey(Schema.Boolean) },
}) {
	static layer(navigate: (href: string, replace: boolean) => Promise<void>) {
		return this.toLayer(({ href, replace }) =>
			Effect.promise(() => navigate(href, replace ?? false)),
		)
	}

	static readonly browser = this.toLayer(
		Effect.map(
			Router.Router,
			(router) =>
				({ href, replace }) =>
					router.navigate(href, { replace }),
		),
	)
}

export class RetryDiscardedNavigation extends Command.Service<RetryDiscardedNavigation>()(
	"dashboard/RetryDiscardedNavigation",
	{ args: { attempt: Router.Attempt }, success: Router.Outcome },
) {
	static readonly layer = this.toLayer(
		Effect.map(
			Router.Router,
			(router) =>
				({ attempt }) =>
					Effect.gen(function* () {
						if (attempt._tag === "Go" && typeof window !== "undefined") {
							const location = router.location()
							const { waitForDraftLocation } = yield* Effect.promise(
								() => import("./DraftDiscardDialog.ts"),
							)
							yield* waitForDraftLocation(location)
						}
						return yield* router.retry(attempt)
					}),
		),
	)
}

// Preserve real link targets, new tabs, and browser context menus.
export const followsLink = (event: Html.PointerPayload) =>
	event.button === 0 && !event.ctrl && !event.meta && !event.shift && !event.alt

export const showInvalidInitialRoute = (
	element: HTMLElement,
	resolves: (href: string) => boolean,
): boolean => {
	const { pathname, search, hash } = window.location
	let validPath: boolean
	try {
		validPath = decodeURI(pathname).startsWith("/")
	} catch {
		validPath = false
	}
	// Malformed escapes match the router's catch-all. Show the error before checking sign-in.
	if (validPath && resolves(pathname + search + hash)) {
		return false
	}
	const heading = document.createElement("h1")
	heading.textContent = "Page not found"
	const sessions = document.createElement("a")
	sessions.href = "/sessions"
	sessions.textContent = "Open Sessions"
	element.replaceChildren(heading, sessions)
	return true
}

export const hrefWith = (
	path: string,
	search: Readonly<Record<string, string | number | undefined>>,
) => {
	const params = new URLSearchParams()
	for (const [key, value] of Object.entries(search)) {
		if (value !== undefined) {
			params.set(key, String(value))
		}
	}
	const query = params.toString()
	return query === "" ? path : `${path}?${query}`
}

export const withAnchor = (href: string, id: string) => {
	const [path = href] = href.split("#", 1)
	return `${path}#${encodeURIComponent(id)}`
}

export const artifactPath = (id: string, version?: number, path?: string, from?: string) =>
	hrefWith(`/artifacts/${encodeURIComponent(id)}`, { version, path, from })

export const vaultCredentialPath = (vault: string, credential: string) =>
	hrefWith(`/vaults/${encodeURIComponent(vault)}`, { credential })

export const readRouteNumber = (raw: string | undefined): number | undefined => {
	if (raw === undefined) {
		return undefined
	}
	try {
		const value: unknown = JSON.parse(raw)
		return typeof value === "number" ? value : undefined
	} catch {
		return undefined
	}
}
