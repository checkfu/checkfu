import { coreSectionFor, screenModules } from "./CoreDashboard.ts"

const sectionScreens = {
	"/sessions": ["sessions"],
	"/runs": ["runs"],
	"/issues": ["issues"],
	"/evals": ["evals"],
	"/agents": ["catalog"],
	"/environments": ["catalog"],
	"/automations": ["catalog"],
	"/files": ["files"],
	"/artifacts": ["catalog"],
	"/memory-stores": ["catalog"],
	"/vaults": ["vaults"],
	"/integrations": ["integrationCatalog"],
	"/api-keys": ["apiKeys"],
	"/browser-sessions": ["signIns"],
	"/members": ["members"],
	"/traces": ["traces"],
	"/webhooks": ["webhooks"],
	"/models": ["models"],
	"/budgets": ["budgets"],
	"/usage": ["usage"],
} as const satisfies Record<string, ReadonlyArray<keyof typeof screenModules>>

// A chunk asked for ahead of a visit that fails to load is not a reason to reload the page: the visit asks
// again, and reloads then if it must. Vite tells such a failure to the window, where the entry's handler
// reloads; this stands before it while the chunk is being asked for.
let asking = 0
const quiet = (event: Event) => {
	event.stopImmediatePropagation()
}
const ask = async (
	modules: typeof screenModules,
	key: keyof typeof screenModules,
): Promise<void> => {
	if (asking++ === 0) {
		window.addEventListener("vite:preloadError", quiet, { capture: true })
	}
	try {
		await modules[key]()
	} catch {
		/* The visit asks again. */
	} finally {
		if (--asking === 0) {
			window.removeEventListener("vite:preloadError", quiet, { capture: true })
		}
	}
}

/** Asks for the chunks of the screen a sidebar link opens. */
export const preloadScreens = async (
	href: string,
	modules: typeof screenModules = screenModules,
): Promise<void> => {
	// a sidebar link may carry a search ("/integrations?view=catalog")
	const section = coreSectionFor(href.split(/[?#]/u)[0] ?? href)?.href
	for (const key of Object.entries(sectionScreens).find(([path]) => path === section)?.[1] ?? []) {
		await ask(modules, key)
	}
}
