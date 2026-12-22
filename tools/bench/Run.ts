import { execFileSync } from "node:child_process"
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve, sep } from "node:path"
import { performance } from "node:perf_hooks"
import { fileURLToPath, pathToFileURL } from "node:url"
import * as Schema from "effect/Schema"
import { collectCodebaseMetrics } from "./CodebaseMetrics.ts"
import { BenchmarkBaselineJson, RepoGcSample } from "./Schema.ts"
import type { BenchmarkBaseline, WorkerBundleMetric } from "./Schema.ts"

export const EXCLUDED_WALK_DIRS = new Set([
	"node_modules",
	".venv",
	".git",
	"target",
	".next",
	"__pycache__",
])

export interface StatFingerprint {
	readonly size: number
	readonly mtimeMs: number
}

export const statWalkTree = (
	root: string,
	previous: ReadonlyMap<string, StatFingerprint> = new Map(),
) => {
	const current = new Map<string, StatFingerprint>()
	const dirty: Array<string> = []
	const walk = (dir: string, prefix: string) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			if (entry.isDirectory()) {
				if (!EXCLUDED_WALK_DIRS.has(entry.name)) {
					walk(join(dir, entry.name), `${prefix}${entry.name}/`)
				}
				continue
			}
			if (!entry.isFile()) {
				continue
			}
			const rel = `${prefix}${entry.name}`
			const st = lstatSync(join(dir, entry.name))
			const fp = { size: st.size, mtimeMs: st.mtimeMs }
			current.set(rel, fp)
			const prev = previous.get(rel)
			if (prev === undefined || prev.size !== fp.size || prev.mtimeMs !== fp.mtimeMs) {
				dirty.push(rel)
			}
		}
	}
	walk(root, "")
	return { current, dirty }
}

export const benchmarkStatWalk = (fileCount = 50_000, excludedFiles = 2000) => {
	const root = mkdtempSync(join(tmpdir(), "checkfu-stat-walk-"))
	try {
		const dirs = 200
		const perDir = Math.ceil(fileCount / dirs)
		let created = 0
		for (let dirIndex = 0; dirIndex < dirs && created < fileCount; dirIndex++) {
			const dir = join(root, `pkg-${String(dirIndex).padStart(3, "0")}`)
			mkdirSync(dir, { recursive: true })
			for (let fileIndex = 0; fileIndex < perDir && created < fileCount; fileIndex++) {
				writeFileSync(join(dir, `file-${String(fileIndex).padStart(3, "0")}.ts`), "export {}\n")
				created += 1
			}
		}
		const nodeModules = join(root, "node_modules", "dep")
		const venv = join(root, ".venv", "lib")
		mkdirSync(nodeModules, { recursive: true })
		mkdirSync(venv, { recursive: true })
		for (let i = 0; i < excludedFiles; i++) {
			const target = i % 2 === 0 ? nodeModules : venv
			writeFileSync(join(target, `ignored-${i}.js`), "x")
		}

		const coldStart = performance.now()
		const cold = statWalkTree(root)
		const coldMs = Math.round((performance.now() - coldStart) * 100) / 100

		// Mutate a single file to measure incremental dirty detection.
		writeFileSync(join(root, "pkg-000", "file-000.ts"), "export const changed = true\n")
		const warmStart = performance.now()
		const warm = statWalkTree(root, cold.current)
		const warmMs = Math.round((performance.now() - warmStart) * 100) / 100

		return {
			file_count: cold.current.size,
			excluded_dir_files: excludedFiles,
			cold_ms: coldMs,
			warm_ms: warmMs,
			dirty_detected: warm.dirty.length,
			budget_ms: 1000,
		}
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
}

export const benchmarkFanInSettlement = async (sessions = 50) => {
	// Single-writer serialized queue simulating 50 concurrent sessions settling into one DO.
	let tail = Promise.resolve()
	let totalCost = 0
	const latencies: Array<number> = []
	const startAll = performance.now()
	await Promise.all(
		Array.from({ length: sessions }, (_, index) => {
			const submitted = performance.now()
			const next = tail.then(() => {
				totalCost += index + 1
				latencies.push(performance.now() - submitted)
			})
			tail = next
			return next
		}),
	)
	const totalMs = Math.round((performance.now() - startAll) * 100) / 100
	if (totalCost < 0) {
		throw new Error("Unreachable")
	}
	const sorted = latencies.toSorted((a, b) => a - b)
	const at = (p: number) =>
		Math.round((sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0) * 100) /
		100
	return {
		sessions,
		p50_ms: at(0.5),
		p95_ms: at(0.95),
		max_ms: at(1),
		total_ms: totalMs,
	}
}

const currentGitSha = () => {
	try {
		return execFileSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim()
	} catch {
		return "unknown"
	}
}

const WORKER_ENTRIES = [
	{ name: "ApiWorker", entries: ["ApiWorker.js"] },
	{ name: "PiHarnessWorker", entries: ["SessionHostWorker.js", "TurnBudgetSessionHostWorker.js"] },
	{ name: "CodemodeSandboxWorker", entries: ["PiCodemodeSandboxWorker.js"] },
	{ name: "TenantWorker", entries: ["TenantWorker.js"] },
	{ name: "RepoWorker", entries: ["RepoWorker.js"] },
] as const

const ProbeResultSchema = Schema.fromJsonString(
	Schema.Struct({ cpuMs: Schema.Finite, loaded: Schema.Array(Schema.String) }),
)

const bundleFiles = (root: string): ReadonlyArray<string> =>
	readdirSync(root, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => join(entry.parentPath, entry.name))

export const measureWorkerBundles = (
	bundlesDir: string,
	stackPrefix: string,
): ReadonlyArray<WorkerBundleMetric> => {
	const probePath = resolve(import.meta.dirname, "../../apps/api/test/workerd/StartupProbe.mjs")
	const scratch = mkdtempSync(join(tmpdir(), "checkfu-bench-workers-"))
	const { NODE_OPTIONS: _ignored, ...inherited } = process.env
	const env: NodeJS.ProcessEnv = { ...inherited, NODE_DISABLE_COMPILE_CACHE: "1" }
	try {
		const metrics: Array<WorkerBundleMetric> = []
		for (const spec of WORKER_ENTRIES) {
			const dir = join(bundlesDir, `${stackPrefix}-${spec.name}`)
			if (!existsSync(dir)) {
				continue
			}
			const root = realpathSync(dir)
			const entryName = spec.entries.find((candidate) => existsSync(join(root, candidate)))
			if (entryName === undefined) {
				continue
			}
			const samples: Array<typeof ProbeResultSchema.Type> = []
			for (let sample = 0; sample < 3; sample++) {
				const resultFile = join(scratch, `${spec.name}-${sample}.json`)
				execFileSync("node", [probePath, pathToFileURL(join(root, entryName)).href, resultFile], {
					env,
					stdio: ["ignore", "ignore", "inherit"],
					timeout: 15_000,
				})
				samples.push(Schema.decodeSync(ProbeResultSchema)(readFileSync(resultFile, "utf8")))
			}
			const inBundle = pathToFileURL(root + sep).href
			const eager = (samples[0]?.loaded ?? [])
				.filter((url) => url.startsWith(inBundle))
				.map((url) => fileURLToPath(url))
			const totalBytes = bundleFiles(root)
				.filter((file) => !file.endsWith(".map"))
				.reduce((sum, file) => sum + statSync(file).size, 0)
			const eagerBytes = eager.reduce((sum, file) => sum + statSync(file).size, 0)
			const startupCpuMs = Math.round(Math.min(...samples.map((s) => s.cpuMs)) * 100) / 100
			metrics.push({
				name: spec.name,
				total_bytes: totalBytes,
				eager_bytes: eagerBytes,
				startup_cpu_ms: startupCpuMs,
			})
		}
		return metrics
	} finally {
		rmSync(scratch, { recursive: true, force: true })
	}
}

export const runBenchmark = async (options?: {
	readonly phase?: string
	readonly statWalkFiles?: number
	readonly fanInSessions?: number
	readonly workers?: ReadonlyArray<WorkerBundleMetric>
	readonly bundlesDir?: string
	readonly stackPrefix?: string
}): Promise<BenchmarkBaseline> => {
	const statWalk = benchmarkStatWalk(options?.statWalkFiles ?? 50_000)
	const fanIn = await benchmarkFanInSettlement(options?.fanInSessions ?? 50)
	const workers =
		options?.workers ??
		(options?.bundlesDir !== undefined && options?.stackPrefix !== undefined
			? measureWorkerBundles(options.bundlesDir, options.stackPrefix)
			: [])
	return {
		schema_version: 1,
		phase: options?.phase ?? "phase-0",
		git_sha: currentGitSha(),
		measured_at: new Date().toISOString(),
		host: {
			platform: process.platform,
			arch: process.arch,
			runtime:
				process.versions.bun !== undefined
					? `bun-${process.versions.bun}`
					: `node-${process.version}`,
		},
		workers,
		stat_walk_50k: statWalk,
		fan_in_50_sessions: fanIn,
		codebase: collectCodebaseMetrics(),
		live_stage: null,
	}
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename
const args = process.argv.slice(2)
if (isMain && args[0] === "--repo-gc") {
	const { benchmarkRepoGc } = await import("./RepoGc.ts")
	const history = Number(args[1] ?? 1000)
	const samples = []
	for (const mode of ["reopened", "warm"] as const) {
		samples.push(await benchmarkRepoGc(history, mode))
	}
	process.stdout.write(
		Schema.encodeSync(Schema.fromJsonString(Schema.Array(RepoGcSample)))(samples) + "\n",
	)
} else if (isMain) {
	const writeIndex = args.indexOf("--write")
	const writePath = writeIndex >= 0 ? args[writeIndex + 1] : undefined
	const phaseIndex = args.indexOf("--phase")
	const phase = phaseIndex >= 0 ? args[phaseIndex + 1] : "phase-0"
	const filesIndex = args.indexOf("--stat-walk-files")
	const statWalkFiles = filesIndex >= 0 ? Number(args[filesIndex + 1]) : 50_000
	const bundlesDirIndex = args.indexOf("--bundles-dir")
	const bundlesDir = bundlesDirIndex >= 0 ? args[bundlesDirIndex + 1] : undefined
	const stackPrefixIndex = args.indexOf("--stack-prefix")
	const stackPrefix = stackPrefixIndex >= 0 ? args[stackPrefixIndex + 1] : undefined
	const result = await runBenchmark({
		...(phase === undefined ? {} : { phase }),
		...(Number.isFinite(statWalkFiles) ? { statWalkFiles } : {}),
		...(bundlesDir === undefined ? {} : { bundlesDir }),
		...(stackPrefix === undefined ? {} : { stackPrefix }),
	})
	const kept =
		writePath !== undefined && existsSync(writePath)
			? Schema.decodeSync(BenchmarkBaselineJson)(readFileSync(writePath, "utf8"))
			: undefined
	const encoded =
		Schema.encodeSync(BenchmarkBaselineJson)({
			...result,
			...(kept?.prompt_cache === undefined ? {} : { prompt_cache: kept.prompt_cache }),
			...(kept?.machine_start === undefined ? {} : { machine_start: kept.machine_start }),
		}) + "\n"
	if (writePath !== undefined) {
		mkdirSync(resolve(writePath, ".."), { recursive: true })
		writeFileSync(writePath, encoded, "utf8")
	}
	process.stdout.write(encoded)
}
