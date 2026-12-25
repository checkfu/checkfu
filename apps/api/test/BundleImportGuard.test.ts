import fs from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"

const API_SRC_ROOT = path.resolve(import.meta.dirname, "../src")

const FORBIDDEN_SRC_PREFIXES: ReadonlyArray<string> = [
	"Session/",
	"Pi/",
	"Harness/",
	"Http/",
	"Workspace/",
]

const isForbiddenPackage = (specifier: string): boolean =>
	specifier.startsWith("@earendil-works/pi-") ||
	specifier === "@cloudflare/computer" ||
	specifier.startsWith("@cloudflare/computer/")

// Strip JS/TS comments while preserving quoted string literals so regex matching ignores comments.
const stripComments = (source: string): string => {
	let out = ""
	let i = 0
	const len = source.length
	while (i < len) {
		const ch = source[i]
		const next = source[i + 1]
		if (ch === "'" || ch === '"' || ch === "`") {
			const quote = ch
			out += ch
			i += 1
			while (i < len) {
				const c = source[i]
				out += c
				if (c === "\\" && i + 1 < len) {
					out += source[i + 1]
					i += 2
					continue
				}
				i += 1
				if (c === quote) {
					break
				}
			}
			continue
		}
		if (ch === "/" && next === "/") {
			i += 2
			while (i < len && source[i] !== "\n") {
				i += 1
			}
			continue
		}
		if (ch === "/" && next === "*") {
			i += 2
			while (i < len && !(source[i] === "*" && source[i + 1] === "/")) {
				i += 1
			}
			i += 2
			out += " "
			continue
		}
		out += ch
		i += 1
	}
	return out
}

const STATIC_IMPORT_EXPORT_RE =
	/\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g
const STATIC_VALUE_IMPORT_EXPORT_RE =
	/\b(?:import|export)\s+(?!type\b)(?:[^"';]*?\s+from\s+)?["']([^"']+)["']/g
const DYNAMIC_IMPORT_RE = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g

const extractStaticValueImportSpecifiers = (source: string): ReadonlyArray<string> => {
	const cleaned = stripComments(source)
	const specifiers = new Set<string>()
	for (const match of cleaned.matchAll(STATIC_VALUE_IMPORT_EXPORT_RE)) {
		const spec = match[1]
		if (spec !== undefined) {
			specifiers.add(spec)
		}
	}
	return [...specifiers]
}

const extractImportSpecifiers = (source: string): ReadonlyArray<string> => {
	const cleaned = stripComments(source)
	const specifiers = new Set<string>()
	for (const match of cleaned.matchAll(STATIC_IMPORT_EXPORT_RE)) {
		const spec = match[1]
		if (spec !== undefined) {
			specifiers.add(spec)
		}
	}
	for (const match of cleaned.matchAll(DYNAMIC_IMPORT_RE)) {
		const spec = match[1]
		if (spec !== undefined) {
			specifiers.add(spec)
		}
	}
	return [...specifiers]
}

const resolveRelativeFile = (fromFile: string, specifier: string): string | null => {
	const base = path.resolve(path.dirname(fromFile), specifier)
	const candidates = [base, `${base}.ts`, `${base}.mts`, path.join(base, "index.ts")]
	for (const candidate of candidates) {
		if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
			return candidate
		}
	}
	return null
}

const toPosixRelative = (root: string, target: string): string =>
	path.relative(root, target).replaceAll("\\", "/")

interface ImportGraphResult {
	readonly visitedFiles: ReadonlyArray<string>
	readonly violations: ReadonlyArray<string>
}

const collectImportGraph = (entryRelPath: string): ImportGraphResult => {
	const entryFile = path.resolve(API_SRC_ROOT, entryRelPath)
	const visited = new Set<string>()
	const violations: Array<string> = []
	const queue: Array<{ readonly file: string; readonly chain: ReadonlyArray<string> }> = [
		{ file: entryFile, chain: [entryRelPath] },
	]

	while (queue.length > 0) {
		const current = queue.shift()
		if (current === undefined || visited.has(current.file)) {
			continue
		}
		visited.add(current.file)
		const source = fs.readFileSync(current.file, "utf8")
		for (const specifier of extractImportSpecifiers(source)) {
			if (specifier.startsWith(".")) {
				const resolved = resolveRelativeFile(current.file, specifier)
				if (resolved === null) {
					violations.push(
						`Unresolved relative import "${specifier}" from ${current.chain.join(" -> ")}`,
					)
					continue
				}
				const rel = toPosixRelative(API_SRC_ROOT, resolved)
				const nextChain = [...current.chain, rel]
				if (FORBIDDEN_SRC_PREFIXES.some((prefix) => rel.startsWith(prefix))) {
					violations.push(`Forbidden local import: ${nextChain.join(" -> ")}`)
				}
				if (!visited.has(resolved)) {
					queue.push({ file: resolved, chain: nextChain })
				}
			} else if (isForbiddenPackage(specifier)) {
				violations.push(`Forbidden package import: ${current.chain.join(" -> ")} -> ${specifier}`)
			}
		}
	}

	return {
		visitedFiles: [...visited].map((file) => toPosixRelative(API_SRC_ROOT, file)).toSorted(),
		violations,
	}
}

const collectStaticValueGraph = (entryRelPath: string) => {
	const entryFile = path.resolve(API_SRC_ROOT, entryRelPath)
	const visited = new Set<string>()
	const packages = new Set<string>()
	const queue: Array<string> = [entryFile]
	while (queue.length > 0) {
		const current = queue.shift()
		if (current === undefined || visited.has(current)) {
			continue
		}
		visited.add(current)
		const source = fs.readFileSync(current, "utf8")
		for (const specifier of extractStaticValueImportSpecifiers(source)) {
			if (specifier.startsWith(".")) {
				const resolved = resolveRelativeFile(current, specifier)
				if (resolved !== null && !visited.has(resolved)) {
					queue.push(resolved)
				}
			} else {
				packages.add(specifier)
			}
		}
	}
	return {
		visitedFiles: [...visited].map((file) => toPosixRelative(API_SRC_ROOT, file)).toSorted(),
		packages: [...packages].toSorted(),
	}
}

it.each([
	"Incoming/InboundChannelImages.ts",
	"Incoming/InboundChannels.ts",
	"Session/SessionFileMount.ts",
	"Session/SessionInputs.ts",
	"Session/ImageInputs.ts",
	"Session/ModelImageSupport.ts",
	"Artifacts/ArtifactInputs.ts",
	"Artifacts/ArtifactReadSupport.ts",
	"Memory/AgentDefaultMemoryStore.ts",
	"Workflow/AutomationRunExecutor.ts",
	"Workflow/AutomationPlatformEvents.ts",
	"Workflow/AutomationRunActions.ts",
	"Workflow/AutomationRunAgentSession.ts",
	"Workflow/AutomationRunAgentSteps.ts",
	"Workflow/AutomationRunDrive.ts",
	"Workflow/AutomationRunLightweight.ts",
	"Workflow/AutomationRunOutcome.ts",
	"Workflow/AutomationRunParking.ts",
	"Workflow/AutomationRunRecording.ts",
	"Workflow/AutomationRunRecovery.ts",
	"Workflow/AutomationRunResume.ts",
	"Workflow/AutomationRunSettlement.ts",
	"Workflow/AutomationRunStart.ts",
	"Workflow/AutomationRunUsage.ts",
])("keeps %s independent of HTTP handlers", (entry) => {
	const pathName = path.join(API_SRC_ROOT, entry)
	const imports = extractImportSpecifiers(fs.readFileSync(pathName, "utf8"))
	expect(imports.filter((specifier) => specifier.includes("/Http/"))).toEqual([])
})

describe("Lean Worker bundle import guard", () => {
	it("keeps TenantWorker strictly isolated from Session/Pi/Harness/Http/Workspace and heavy runtime deps", () => {
		const graph = collectImportGraph("Tenant/TenantWorker.ts")
		expect(graph.visitedFiles).toContain("Tenant/Tenant.do.ts")
		expect(graph.visitedFiles).toContain("Tenant/TenantStore.ts")
		expect(graph.violations).toEqual([])
	})

	it("keeps RepoWorker strictly isolated from Session/Pi/Harness/Http/Workspace and heavy runtime deps", () => {
		const graph = collectImportGraph("Repo/RepoWorker.ts")
		expect(graph.visitedFiles).toContain("Repo/RepoLineage.do.ts")
		expect(graph.visitedFiles).toContain("Repo/RepoStore.ts")
		expect(graph.visitedFiles).toContain("Sqlite/Outbox.ts")
		expect(graph.violations).toEqual([])
	})

	it("keeps SessionHostWorker entry statically isolated from SessionHostRuntime, DOs, and provider SDKs", () => {
		const graph = collectStaticValueGraph("Harness/SessionHostWorker.ts")
		expect(graph.visitedFiles).toEqual([
			"Compatibility.ts",
			"Harness/SessionHost.ts",
			"Harness/SessionHostWorker.ts",
		])
		expect(graph.packages).toEqual(["@alchemy.run/cloudflare", "effect/Effect"])
	})

	it("keeps ApiWorker entry statically isolated from ApiCalls, heavy schemas, and runtime modules", () => {
		const graph = collectStaticValueGraph("ApiWorker.ts")
		expect(graph.visitedFiles).toEqual(["Api.ts", "ApiWorker.ts", "Compatibility.ts"])
		expect(graph.packages).toEqual([
			"@alchemy.run/cloudflare",
			"effect/Effect",
			"effect/Layer",
			"effect/Struct",
			"node:url",
		])
	})

	it.each([
		"ApiWorkerRuntime.ts",
		"Tenant/TenantClient.ts",
		"Repo/RepoClient.ts",
		"Workspace/SessionWorkspace.do.ts",
	])("lets %s call the tenant and repo objects without their code", (entry) => {
		const { visitedFiles } = collectStaticValueGraph(entry)
		expect(visitedFiles).not.toContain("Tenant/Tenant.do.ts")
		expect(visitedFiles).not.toContain("Repo/RepoLineage.do.ts")
	})

	it.each(["Tenant/TenantStore.ts", "Tenant/TenantWorker.ts"])(
		"keeps %s off the public API's schemas",
		(entry) => {
			const { packages } = collectStaticValueGraph(entry)
			expect(packages).not.toContain("@checkfu/sdk/Schemas")
		},
	)

	it("keeps RepoWorker and RepoLineageDO statically isolated from ArtifactStore, ArtifactFiles, and heavy SDK/effect modules", () => {
		const forbiddenFiles = ["Artifacts/ArtifactStore.ts", "Artifacts/ArtifactFiles.ts"]
		const forbiddenPackages = [
			"@checkfu/sdk/Schemas",
			"effect/http/Mime",
			"effect/encoding/Base64",
			"effect/crypto/Digest",
		]
		for (const entry of ["Repo/RepoWorker.ts", "Repo/RepoLineage.do.ts"]) {
			const graph = collectStaticValueGraph(entry)
			expect(forbiddenFiles.filter((file) => graph.visitedFiles.includes(file))).toEqual([])
			expect(forbiddenPackages.filter((pkg) => graph.packages.includes(pkg))).toEqual([])
			expect(graph.visitedFiles).toContain("Artifacts/ArtifactBucket.ts")
		}
	})
})
