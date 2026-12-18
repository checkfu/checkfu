import { coreSectionFor, screenModules } from "./CoreDashboard.ts"

const sectionScreens = {
	"/sessions": ["sessions"],
	"/agents": ["catalog"],
	"/environments": ["catalog"],
	"/automations": ["catalog"],
	"/files": ["files"],
	"/artifacts": ["catalog"],
	"/memory-stores": ["catalog"],
	"/vaults": ["vaults"],
	"/integrations": ["integrationCatalog"],
	"/api-keys": ["apiKeys"],
	"/webhooks": ["webhooks"],
} as const satisfies Record<string, ReadonlyArray<keyof typeof screenModules>>

/** Asks for the chunks of the screen a sidebar link opens. A chunk that fails to load is asked for again by the visit. */
export const preloadScreens = async (
	href: string,
	modules: typeof screenModules = screenModules,
): Promise<void> => {
	// a sidebar link may carry a search ("/integrations?view=catalog")
	const section = coreSectionFor(href.split(/[?#]/u)[0] ?? href)?.href
	for (const key of Object.entries(sectionScreens).find(([path]) => path === section)?.[1] ?? []) {
		await modules[key]().catch(() => undefined)
	}
}

const whenIdle = (): Promise<void> =>
	new Promise((resolve) => {
		if (typeof requestIdleCallback === "function") {
			requestIdleCallback(() => resolve(), { timeout: 2000 })
		} else {
			setTimeout(resolve, 200)
		}
	})

/** Asks for every sidebar screen's chunks one after another, each when the browser is idle. */
export const preloadAllScreens = async (
	modules: typeof screenModules = screenModules,
): Promise<void> => {
	for (const key of new Set(Object.values(sectionScreens).flat())) {
		await whenIdle()
		await modules[key]().catch(() => undefined)
	}
}
