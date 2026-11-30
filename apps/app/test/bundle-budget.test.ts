import { execFile } from "node:child_process"
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, relative, resolve, sep } from "node:path"
import { brotliCompressSync } from "node:zlib"
import { promisify } from "node:util"
import { build } from "vite"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { catalogPaths } from "../src/effect-ui/paths.ts"

const COLD_ENTRY_JS = 151_000
const ROUTE_JS = 50_000
const FIRST_VIEW_CSS = 20_000

const NATIVE_PAGES = new Map<string, string>([
	["src/routes/sign-in.tsx", "src/pages/SignIn.ts"],
	["src/routes/_app/sessions/index.tsx", "src/pages/Sessions.ts"],
	["src/routes/_app/sessions/$sessionId.tsx", "src/pages/SessionDetail.ts"],
	["src/routes/_app/sessions/new.tsx", "src/pages/NewSession.ts"],
	["src/routes/_app/automations/new.tsx", "src/pages/NewAutomation.ts"],
	["src/routes/_app/automations/$automationId.tsx", "src/pages/Automation.ts"],
	["src/routes/_app/agents/new.tsx", "src/pages/NewAgent.ts"],
	["src/routes/_app/agents/$agentId.tsx", "src/pages/Agent.ts"],
	["src/routes/_app/artifacts/$artifactId.tsx", "src/pages/Artifact.ts"],
	["src/routes/_app/integrations.tsx", "src/pages/Integrations.ts"],
	["src/routes/_app/webhooks/index.tsx", "src/pages/Webhooks.ts"],
	["src/routes/_app/webhooks/$webhookId/index.tsx", "src/pages/Webhooks.ts"],
	["src/routes/_app/webhooks/$webhookId/deliveries/$deliveryId.tsx", "src/pages/Webhooks.ts"],
	["src/routes/_app/vaults/index.tsx", "src/pages/VaultsIndex.ts"],
	["src/routes/_app/vaults/$vaultId.tsx", "src/pages/VaultDetail.ts"],
	["src/routes/_app/vaults/new.tsx", "src/pages/CreateResource.ts"],
	["src/routes/_app/memory-stores/new.tsx", "src/pages/CreateResource.ts"],
	["src/routes/_app/memory-stores/$memoryStoreId/index.tsx", "src/pages/Memory.ts"],
	["src/routes/_app/memory-stores/$memoryStoreId/memories/$memoryId.tsx", "src/pages/Memory.ts"],
	["src/routes/_app/environments/new.tsx", "src/pages/NewEnvironment.ts"],
	["src/routes/_app/environments/$environmentId.tsx", "src/pages/Environment.ts"],
	...catalogPaths.map(
		(kind) => [`src/routes/_app/${kind}/index.tsx`, "src/effect-ui/NativeCatalog.ts"] as const,
	),
])

interface Chunk {
	readonly file: string
	readonly isEntry?: boolean
	readonly imports?: ReadonlyArray<string>
	readonly css?: ReadonlyArray<string>
}

const root = resolve(import.meta.dirname, "..")
const outDir = mkdtempSync(join(tmpdir(), "checkfu-app-build-"))
let manifest: Record<string, Chunk> = {}
const compiledReact = new Set<string>()

beforeAll(async () => {
	// The build resolves production package exports before applying source definitions.
	vi.stubEnv("NODE_ENV", "production")
	try {
		await build({
			root,
			mode: "production",
			logLevel: "silent",
			build: { outDir, manifest: true, emptyOutDir: true },
			plugins: [
				{
					name: "verify-native-dashboard",
					generateBundle(_, bundle) {
						for (const chunk of Object.values(bundle)) {
							if (chunk.type !== "chunk") {
								continue
							}
							for (const id of Object.keys(chunk.modules)) {
								if (
									/[/\\]node_modules[/\\](?:react(?:-dom)?|@tanstack[/\\]react-[^/\\]+)[/\\]/u.test(
										id,
									)
								) {
									compiledReact.add(id)
								}
							}
						}
					},
				},
			],
		})
	} finally {
		vi.unstubAllEnvs()
	}
	manifest = JSON.parse(
		readFileSync(join(outDir, ".vite", "manifest.json"), "utf8"),
	) as typeof manifest
	for (const chunk of Object.values(manifest)) {
		for (const file of [chunk.file, ...(chunk.css ?? [])]) {
			brotliOf(file)
		}
	}
}, 120_000)

afterAll(() => rmSync(outDir, { recursive: true, force: true }))

const closure = (keys: ReadonlyArray<string>): ReadonlySet<string> => {
	const seen = new Set<string>()
	const visit = (key: string) => {
		if (seen.has(key)) {
			return
		}
		seen.add(key)
		for (const next of manifest[key]?.imports ?? []) {
			visit(next)
		}
	}
	keys.forEach(visit)
	return seen
}

const compressed = new Map<string, number>()
const brotliOf = (file: string): number => {
	const known = compressed.get(file)
	if (known !== undefined) {
		return known
	}
	const size = brotliCompressSync(readFileSync(join(outDir, file))).length
	compressed.set(file, size)
	return size
}
const brotli = (files: Iterable<string>): number =>
	[...new Set(files)].reduce((total, file) => total + brotliOf(file), 0)

const jsOf = (keys: Iterable<string>) => [...keys].flatMap((key) => manifest[key]?.file ?? [])
const cssOf = (keys: Iterable<string>) => [...keys].flatMap((key) => manifest[key]?.css ?? [])

const NON_SCREEN_ROUTES = new Set([
	"src/routes/__root.tsx", // Root outlet.
	"src/routes/_app.tsx", // Signed-in layout, measured with each child screen.
	"src/routes/_app/index.tsx", // Redirects to sessions.
])

const isScreenRoute = (path: string): boolean =>
	path.startsWith("src/routes/") &&
	/\.[jt]sx?$/u.test(path) &&
	!path.split("/").some((segment) => segment.startsWith(".") || segment.startsWith("-")) &&
	!NON_SCREEN_ROUTES.has(path)

const ROUTES = readdirSync(join(root, "src/routes"), { recursive: true, withFileTypes: true })
	.filter((entry) => entry.isFile())
	.map((entry) => relative(root, join(entry.parentPath, entry.name)).replaceAll(sep, "/"))
	.filter(isScreenRoute)
	.sort()

function expectWithinBudget(route: string, name: string, initialDynamic: ReadonlyArray<string>) {
	const page = NATIVE_PAGES.get(route)
	if (page === undefined) {
		throw new Error(`Dashboard route has no Effect UI page: ${route}`)
	}
	const runtime = "src/effect-ui/entry.ts"
	expect(manifest[runtime], `No manifest entry for ${runtime}`).toBeDefined()
	expect(manifest[page], `No manifest entry for ${page}`).toBeDefined()
	const entry = closure([...Object.keys(manifest).filter((key) => manifest[key]?.isEntry), runtime])
	for (const chunk of initialDynamic) {
		expect(manifest[chunk], `No manifest chunk for ${chunk}`).toBeDefined()
	}
	const cold = closure([...entry, page, ...initialDynamic])
	const specific = [...cold].filter((key) => !entry.has(key))
	expect
		.soft(brotli(jsOf(cold)), `${name} cold JavaScript (Brotli bytes)`)
		.toBeLessThanOrEqual(COLD_ENTRY_JS)
	expect
		.soft(brotli(jsOf(specific)), `${name} route JavaScript (Brotli bytes)`)
		.toBeLessThanOrEqual(ROUTE_JS)
	expect
		.soft(brotli(cssOf(cold)), `${name} cold CSS (Brotli bytes)`)
		.toBeLessThanOrEqual(FIRST_VIEW_CSS)
}

it("builds both the Cloudflare dashboard Worker and its uploaded browser assets", async () => {
	await promisify(execFile)(
		"bun",
		[
			"--no-env-file",
			"-e",
			String.raw`
import assert from "node:assert/strict"
import { access, readFile } from "node:fs/promises"
import { join } from "node:path"
import { viteBuild } from "@alchemy.run/cloudflare/Workers/Sources/Vite"
import { PlatformServices } from "alchemy/Util/PlatformServices"
import * as Effect from "effect/Effect"
import { COMPATIBILITY_DATE } from "../api/src/Compatibility.ts"

const build = await Effect.runPromise(viteBuild(
  process.cwd(),
  {},
  { main: join(process.cwd(), "worker.ts"), compatibilityDate: COMPATIBILITY_DATE, compatibilityFlags: ["nodejs_compat"] },
  "App",
).pipe(Effect.provide(PlatformServices)))
const worker = await Effect.runPromise(build.serverBundle)
assert.ok(worker?.files[0]?.path.endsWith(".js"), "Cloudflare requires a Worker entry")
assert.ok(build.clientDirectory, "Cloudflare requires a browser asset directory")
const html = await readFile(join(build.clientDirectory, "index.html"), "utf8")
const browserEntry = html.match(/<script type="module"[^>]*src="\/([^"]+)"/u)?.[1]
assert.ok(browserEntry, "The uploaded page must reference a browser entry")
await access(join(build.clientDirectory, browserEntry))
			`,
		],
		{ cwd: realpathSync(root), timeout: 45_000 },
	)
}, 60_000)

describe("first view", () => {
	it("measures every screen in the production manifest", () => {
		expect(ROUTES).toEqual([...NATIVE_PAGES.keys()].sort())
		expect(Object.keys(manifest).filter((key) => key.startsWith("src/routes/"))).toEqual([])
		expect([...compiledReact]).toEqual([])
	})

	it.each(ROUTES)("keeps a cold load of %s within budget", (route) => {
		expectWithinBudget(route, route, [])
	})

	it("keeps the form opened from a session within budget", () => {
		expectWithinBudget("src/routes/_app/automations/new.tsx", "Session scheduling form", [
			"src/session-schedule.ts",
		])
	})

	it("keeps the integration catalog within budget", () => {
		expectWithinBudget("src/routes/_app/integrations.tsx", "Integration catalog", [
			"src/pages/IntegrationCatalog.ts",
		])
	})
})
