import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, relative, resolve } from "node:path"
import { brotliCompressSync } from "node:zlib"
import { promisify } from "node:util"
import * as routes from "@checkfu/sdk/generated/FetchRoutes"
import { build, parseAst } from "vite"
import type { Rolldown } from "vite"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { DashboardRoute } from "../src/effect-ui/routes.ts"

const COLD_ENTRY_JS = 154_900
const ROUTE_JS = 50_000
const FIRST_VIEW_CSS = 20_000

const NATIVE_PAGES = new Map<string, string>([
	["SignIn", "src/pages/SignIn.ts"],
	["SwitchWorkspace", "src/effect-ui/WorkspaceSwitcher.ts"],
	["Sessions", "src/pages/Sessions.ts"],
	["SessionDetail", "src/pages/SessionDetail.ts"],
	["NewSession", "src/pages/NewSession.ts"],
	["NewAutomation", "src/pages/NewAutomation.ts"],
	["Automation", "src/pages/Automation.ts"],
	["WorkflowApprovals", "src/pages/WorkflowApprovals.ts"],
	["WorkspaceWorkflowRuns", "src/pages/WorkspaceWorkflowRuns.ts"],
	["Runs", "src/pages/Runs.ts"],
	["Models", "src/pages/Models.ts"],
	["Budgets", "src/pages/Budgets.ts"],
	["Usage", "src/pages/Usage.ts"],
	["Issues", "src/pages/Issues.ts"],
	["Evals", "src/pages/Evals.ts"],
	["EvalSet", "src/pages/Evals.ts"],
	["EvalRun", "src/pages/Evals.ts"],
	["AutomationRun", "src/pages/AutomationRun.ts"],
	["NewAgent", "src/pages/NewAgent.ts"],
	["AgentDetail", "src/pages/Agent.ts"],
	["ArtifactDetail", "src/pages/Artifact.ts"],
	["NewArtifact", "src/pages/NewArtifact.ts"],
	["NewSkill", "src/pages/NewSkill.ts"],
	["Files", "src/pages/FileLibrary.ts"],
	["Integrations", "src/pages/Integrations.ts"],
	["ApiKeys", "src/pages/ApiKeys.ts"],
	["SignIns", "src/pages/SignIns.ts"],
	["Members", "src/pages/Members.ts"],
	["Traces", "src/pages/Traces.ts"],
	["Webhooks", "src/pages/Webhooks.ts"],
	["Webhook", "src/pages/Webhooks.ts"],
	["WebhookDelivery", "src/pages/Webhooks.ts"],
	["Vaults", "src/pages/VaultsIndex.ts"],
	["VaultDetail", "src/pages/VaultDetail.ts"],
	["NewVault", "src/pages/CreateResource.ts"],
	["NewMemoryStore", "src/pages/CreateResource.ts"],
	["MemoryStore", "src/pages/Memory.ts"],
	["MemoryEntry", "src/pages/Memory.ts"],
	["NewEnvironment", "src/pages/NewEnvironment.ts"],
	["Environment", "src/pages/Environment.ts"],
	["Agents", "src/effect-ui/NativeCatalog.ts"],
	["Environments", "src/effect-ui/NativeCatalog.ts"],
	["Automations", "src/effect-ui/NativeCatalog.ts"],
	["Artifacts", "src/effect-ui/NativeCatalog.ts"],
	["Memory", "src/effect-ui/NativeCatalog.ts"],
])

interface Chunk {
	readonly file: string
	readonly isEntry?: boolean
	readonly imports?: ReadonlyArray<string>
	readonly css?: ReadonlyArray<string>
}

const root = resolve(import.meta.dirname, "..")
const repo = resolve(root, "../..")

// Production names chunks by content hash, and the cold entry's preload table
// lists dozens of them, so any edit anywhere re-rolls those bytes and moves the
// Brotli total by about 100 bytes. Same-length names derived from chunk identity
// keep the measured bytes representative and make them change only with code.
const stableId = (key: string) => createHash("sha256").update(key).digest("base64url").slice(0, 8)
const fromRepo = (id: string) =>
	id.startsWith(repo) ? relative(repo, id).replaceAll("\\", "/") : id
const chunkId = (chunk: Rolldown.PreRenderedChunk) =>
	stableId(
		`${chunk.name}\0${fromRepo(chunk.facadeModuleId ?? chunk.moduleIds.toSorted()[0] ?? "")}`,
	)
const assetFileNames = (asset: Rolldown.PreRenderedAsset) =>
	`assets/[name]-${stableId([...asset.names, ...asset.originalFileNames.map(fromRepo)].join("\0"))}[extname]`
const entryFileNames = (chunk: Rolldown.PreRenderedChunk) => `assets/[name]-${chunkId(chunk)}.js`
const chunkFileNames = (chunk: Rolldown.PreRenderedChunk) => `assets/${chunkId(chunk)}.js`
const outDir = mkdtempSync(join(tmpdir(), "checkfu-app-build-"))
let manifest: Record<string, Chunk> = {}
const legacyModules = new Set<string>()
const chunkModules = new Map<string, ReadonlyArray<string>>()

beforeAll(async () => {
	// The build resolves production package exports before applying source definitions.
	vi.stubEnv("NODE_ENV", "production")
	try {
		await build({
			root,
			mode: "production",
			logLevel: "silent",
			build: { outDir, manifest: true, emptyOutDir: true },
			environments: {
				client: {
					build: {
						rolldownOptions: { output: { assetFileNames, entryFileNames, chunkFileNames } },
					},
				},
			},
			plugins: [
				{
					name: "verify-native-dashboard",
					generateBundle(_, bundle) {
						for (const chunk of Object.values(bundle)) {
							if (chunk.type !== "chunk") {
								continue
							}
							chunkModules.set(chunk.fileName, Object.keys(chunk.modules))
							for (const id of Object.keys(chunk.modules)) {
								if (
									/[/\\]node_modules[/\\](?:react(?:-dom)?|@tanstack[/\\]react-[^/\\]+)[/\\]/u.test(
										id,
									)
								) {
									legacyModules.add(id)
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

const bytesLeft = new Map<string, number>()

afterAll(() => {
	rmSync(outDir, { recursive: true, force: true })
	const pages = [...bytesLeft].toSorted(([, one], [, other]) => one - other)
	process.stdout.write(
		`Cold JavaScript left of ${COLD_ENTRY_JS} Brotli bytes:\n${pages.map(([name, left]) => `${left} ${name}\n`).join("")}`,
	)
})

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

const ROUTES = Object.keys(DashboardRoute.routes)
	.filter((tag) => tag !== "Home" && tag !== "NotFound")
	.sort()

const coldEntry = () => {
	const runtime = "src/effect-ui/entry.ts"
	expect(manifest[runtime], `No manifest entry for ${runtime}`).toBeDefined()
	return closure([...Object.keys(manifest).filter((key) => manifest[key]?.isEntry), runtime])
}

const ROUTE_BY_NAME = new Map<string, string>(Object.entries(routes))
const pathOf = (route: string) => route.split(" ")[2] ?? route

const fetchImportsOf = (id: string): ReadonlyArray<string> => {
	const file = id.split("?")[0] ?? id
	if (!file.startsWith(repo) || !/\.[cm]?[jt]s$/u.test(file)) {
		return []
	}
	const source = readFileSync(file, "utf8")
	if (!source.includes("@checkfu/sdk/fetch")) {
		return []
	}
	return parseAst(source, { lang: "ts" }).body.flatMap((node) =>
		node.type === "ImportDeclaration" &&
		node.importKind !== "type" &&
		node.source.value === "@checkfu/sdk/fetch"
			? node.specifiers.flatMap((specifier) =>
					specifier.type === "ImportSpecifier" &&
					specifier.importKind !== "type" &&
					specifier.imported.type === "Identifier"
						? (ROUTE_BY_NAME.get(specifier.imported.name) ?? [])
						: [],
				)
			: [],
	)
}

function expectWithinBudget(
	route: string,
	name: string,
	initialDynamic: ReadonlyArray<string>,
	page = NATIVE_PAGES.get(route),
) {
	if (page === undefined) {
		throw new Error(`Dashboard route has no Effect UI page: ${route}`)
	}
	expect(manifest[page], `No manifest entry for ${page}`).toBeDefined()
	const entry = coldEntry()
	for (const chunk of initialDynamic) {
		expect(manifest[chunk], `No manifest chunk for ${chunk}`).toBeDefined()
	}
	const cold = closure([...entry, page, ...initialDynamic])
	const specific = [...cold].filter((key) => !entry.has(key))
	const coldBytes = brotli(jsOf(cold))
	bytesLeft.set(name, COLD_ENTRY_JS - coldBytes)
	expect
		.soft(coldBytes, `${name} cold JavaScript (Brotli bytes)`)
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
	it("carries in its cold entry only the API routes that cold modules import", () => {
		const files = jsOf(coldEntry())
		const imported = new Set(
			files
				.flatMap((file) => chunkModules.get(file) ?? [])
				.flatMap(fetchImportsOf)
				.map(pathOf),
		)
		const code = files.map((file) => readFileSync(join(outDir, file), "utf8")).join("\n")
		const carried = [...new Set([...ROUTE_BY_NAME.values()].map(pathOf))].filter((path) =>
			[" ", '"', "'", "`"].some((end) => code.includes(`${path}${end}`)),
		)
		expect(imported.size).toBeGreaterThan(0)
		expect(carried.length).toBeGreaterThan(0)
		expect(carried.filter((path) => !imported.has(path))).toEqual([])
	})

	it("leaves the address checks that only some forms need out of the cold entry", () => {
		const addressChecks = (file: string) =>
			(chunkModules.get(file) ?? []).filter((id) => /\/effect\/dist\/net\//u.test(id))
		expect([...chunkModules.keys()].flatMap(addressChecks).length).toBeGreaterThan(0)
		expect(jsOf(coldEntry()).flatMap(addressChecks)).toEqual([])
	})

	// The build drops a property read whose value nothing uses (see `treeshake` in vite.config.ts).
	it("carries no module that forces layout by reading a property and dropping its value", () => {
		const forcesLayout =
			/^\s*(?:void\s+)?[\w$.?]+\.(?:offset|client|scroll)(?:Width|Height|Top|Left);?$/mu
		const files = new Set([...chunkModules.values()].flat().map((id) => id.split("?")[0] ?? id))
		const sources = [...files].filter((file) => /\.[cm]?[jt]s$/u.test(file) && existsSync(file))
		expect(sources.length).toBeGreaterThan(0)
		expect(sources.filter((file) => forcesLayout.test(readFileSync(file, "utf8")))).toEqual([])
	})

	// In a cycle one chunk runs before the chunk it needs, and a module that calls it while loading stops the page.
	it("builds no chunk that imports itself through another chunk", () => {
		const importsItself = (key: string) => closure(manifest[key]?.imports ?? []).has(key)
		expect(Object.keys(manifest).filter(importsItself)).toEqual([])
	})

	it("starts the built page and shows the sign-in form", async () => {
		const script = join(import.meta.dirname, "helpers/StartBuild.mjs")
		const { stdout } = await promisify(execFile)("node", [script, outDir], { timeout: 30_000 })
		expect(stdout).toContain("Sign in to Checkfu")
	}, 30_000)

	it("measures every screen in the production manifest", () => {
		expect(ROUTES).toEqual([...NATIVE_PAGES.keys()].sort())
		expect(Object.keys(manifest).filter((key) => key.startsWith("src/routes/"))).toEqual([])
		expect([...legacyModules]).toEqual([])
	})

	it.each(ROUTES)("keeps a cold load of %s within budget", (route) => {
		expectWithinBudget(
			route,
			route,
			route === "NewAgent"
				? ["src/pages/AgentForm.ts"]
				: route === "Automation"
					? ["src/pages/AutomationPage.ts"]
					: [],
		)
	})

	it("keeps a saved Automation revision within budget", () => {
		expectWithinBudget(
			"Automation",
			"Saved Automation revision",
			["src/pages/AutomationPage.ts"],
			"src/pages/AutomationVersionHistory.ts",
		)
	})

	it("keeps a completed Automation run with its reply within budget", () => {
		expectWithinBudget("AutomationRun", "Completed Automation run", [
			"src/pages/AutomationRunReply.ts",
		])
	})

	it("keeps the form opened from a session within budget", () => {
		expectWithinBudget("NewAutomation", "Session scheduling form", ["src/session-schedule.ts"])
	})

	it("keeps the form opened from a saved resource within budget", () => {
		expectWithinBudget(
			"NewAutomation",
			"Automation draft from a resource",
			[],
			"src/pages/MountAutomationDraft.ts",
		)
	})

	it("keeps the integration catalog within budget", () => {
		expectWithinBudget("Integrations", "Integration catalog", [], "src/pages/IntegrationCatalog.ts")
	})
})
