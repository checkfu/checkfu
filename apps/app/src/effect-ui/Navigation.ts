import { Command, Router, Subscription } from "effect/ui"
import type { Component } from "effect/ui"
import type { Html } from "effect/ui/html"
import type { DraftQuestion as DraftQuestionPart } from "./DraftQuestion.ts"
import { Effect, Schema } from "effect"

/** What the Dashboard asks about the navigation a draft holds back. */
export const DraftQuestion = Schema.Struct({ resource: Schema.String, saving: Schema.Boolean })
interface Drafts {
	readonly held: boolean
	readonly question: typeof DraftQuestion.Type | null
}

let drafts: Drafts = { held: false, question: null }
let guards = 0
const draftWatchers = new Set<(drafts: Drafts) => void>()
interface DraftGuardSlot {
	part: ReturnType<typeof Component.lazy<typeof DraftQuestionPart>> | null
	readonly change: (count: -1 | 0 | 1, question?: Drafts["question"]) => void
}
/** Counts the drafts of a page and passes on their question. Only pages with a form load what draws it. */
export const draftGuard: DraftGuardSlot = {
	part: null,
	change: (count, question = drafts.question) => {
		guards += count
		drafts = { held: guards > 0, question }
		for (const watch of draftWatchers) {
			watch(drafts)
		}
	},
}

/** Tells whether the page holds a draft that no navigation may drop, and what to ask about it. */
export const watchDrafts = <Message>(toMessage: (drafts: Drafts) => Message) =>
	Subscription.direct<typeof toMessage, Message>(
		"dashboard/WatchDrafts",
		null,
		toMessage,
		(_context, controls) => {
			const watch = (now: Drafts) => controls.enter((latest) => controls.emit(latest(now)))
			draftWatchers.add(watch)
			return () => draftWatchers.delete(watch)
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
