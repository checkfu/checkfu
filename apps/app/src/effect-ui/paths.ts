export const catalogPaths = [
	"agents",
	"environments",
	"automations",
	"artifacts",
	"memory-stores",
] as const

const nativePaths: ReadonlySet<string> = new Set([
	"/",
	"/sign-in",
	"/sessions",
	"/sessions/new",
	"/vaults",
	"/integrations",
	"/vaults/new",
	"/environments/new",
	"/memory-stores/new",
	...catalogPaths.map((kind) => `/${kind}`),
])

export const usesEffectUI = (pathname: string) => {
	const path = pathname.replace(/\/$/u, "") || "/"
	return (
		nativePaths.has(path) ||
		/^\/(?:environments|artifacts|agents|vaults|automations)\/[^/]+$/u.test(path) ||
		/^\/memory-stores\/[^/]+(?:\/memories\/[^/]+)?$/u.test(path) ||
		/^\/webhooks(?:\/[^/]+(?:\/deliveries\/[^/]+)?)?$/u.test(path)
	)
}
