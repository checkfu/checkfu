import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve, sep } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { gzipSync } from "node:zlib"
import * as Schema from "effect/Schema"

const PROBE = fileURLToPath(new URL("./StartupProbe.mjs", import.meta.url))
const SAMPLES = 3
const PROBE_TIMEOUT_MS = 15_000

const ProbeResult = Schema.fromJsonString(
	Schema.Struct({ cpuMs: Schema.Finite, loaded: Schema.Array(Schema.String) }),
)

export interface BundleMeasurement {
	readonly eagerBytes: number
	readonly eagerFiles: ReadonlyArray<string>
	readonly totalBytes: number
	readonly gzipBytes: number
	readonly startupCpuMs: number
	readonly harnessSources: ReadonlyArray<string>
	readonly eagerContributors: ReadonlyArray<{ readonly source: string; readonly bytes: number }>
}

export interface WorkerBundleSpec {
	readonly name:
		| "ApiWorker"
		| "PiHarnessWorker"
		| "CodemodeSandboxWorker"
		| "TenantWorker"
		| "RepoWorker"
	readonly entry: string
}

export const WORKER_BUNDLE_SPECS: ReadonlyArray<WorkerBundleSpec> = [
	{ name: "ApiWorker", entry: "ApiWorker.js" },
	{ name: "PiHarnessWorker", entry: "SessionHostWorker.js" },
	{ name: "CodemodeSandboxWorker", entry: "PiCodemodeSandboxWorker.js" },
	{ name: "TenantWorker", entry: "TenantWorker.js" },
	{ name: "RepoWorker", entry: "RepoWorker.js" },
]

export const WorkerBaselineMetricSchema = Schema.Struct({
	name: Schema.String,
	total_bytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
	eager_bytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
	startup_cpu_ms: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
})

export type WorkerBaselineMetric = typeof WorkerBaselineMetricSchema.Type

const BaselineWorkersFileSchema = Schema.fromJsonString(
	Schema.Struct({
		workers: Schema.Array(WorkerBaselineMetricSchema),
	}),
)

const DEFAULT_BASELINE_PATH = resolve(import.meta.dirname, "../../../../benchmarks/baseline.json")

/**
 * Loads committed per-Worker cold-start and bundle size baselines from `benchmarks/baseline.json`.
 */
export const loadWorkerBaselines = (
	baselinePath = DEFAULT_BASELINE_PATH,
): ReadonlyMap<string, WorkerBaselineMetric> => {
	const parsed = Schema.decodeSync(BaselineWorkersFileSchema)(readFileSync(baselinePath, "utf8"))
	return new Map(parsed.workers.map((worker) => [worker.name, worker]))
}

/**
 * Formats a `BundleMeasurement` into the `benchmarks/baseline.json` `workers[]` entry shape.
 */
export const toWorkerBaselineMetric = (
	name: string,
	measured: BundleMeasurement,
): WorkerBaselineMetric => ({
	name,
	total_bytes: measured.totalBytes,
	eager_bytes: measured.eagerBytes,
	startup_cpu_ms: Math.round(measured.startupCpuMs * 100) / 100,
})

const probeEnv = (): NodeJS.ProcessEnv => {
	const { NODE_OPTIONS: _ignored, ...inherited } = process.env
	return { ...inherited, NODE_DISABLE_COMPILE_CACHE: "1" }
}

const HARNESS_SOURCE =
	/node_modules\/(?:openai|agents|@anthropic-ai\/[^/]+|@earendil-works\/[^/]+)\/[^"]*/
const MODEL_TABLE =
	/@earendil-works\/pi-ai\/dist\/(?:model-catalog\.js|providers\/(?:data\/[^/]+\.json|[^/]+\.models\.js))$/

const bundleFiles = (root: string): ReadonlyArray<string> =>
	readdirSync(root, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => join(entry.parentPath, entry.name))

const harnessSources = (root: string): ReadonlyArray<string> =>
	bundleFiles(root)
		.filter((file) => file.endsWith(".js.map"))
		.flatMap((file) => {
			const map = JSON.parse(readFileSync(file, "utf8")) as {
				readonly sources?: ReadonlyArray<string>
			}
			return map.sources ?? []
		})
		.filter((source) => HARNESS_SOURCE.test(source) && !MODEL_TABLE.test(source))
		.toSorted()

const STATIC_CHUNK_IMPORT = /\b(?:from|import)\s*["'](\.\.?\/[^"']+\.js)["']/g

/** The chunks of a bundle that import each other, or that import chunks that do. */
export const chunksInImportCycles = (dir: string): ReadonlyArray<string> => {
	const pending = new Map(
		bundleFiles(dir)
			.filter((file) => file.endsWith(".js"))
			.map((file) => [
				file,
				[...readFileSync(file, "utf8").matchAll(STATIC_CHUNK_IMPORT)].flatMap(([, imported]) =>
					imported === undefined ? [] : join(dirname(file), imported),
				),
			]),
	)
	for (let before = Infinity; pending.size < before;) {
		before = pending.size
		for (const [name, imports] of pending) {
			if (!imports.some((imported) => pending.has(imported))) {
				pending.delete(name)
			}
		}
	}
	return [...pending.keys()].map((file) => file.slice(dir.length + 1)).toSorted()
}

export const CHUNK_CYCLE_HELP =
	"These bundle files import each other, or import files that do, so a module can run before one it needs. Move what they share into a module that imports neither, or remove strictExecutionOrder: false (BUILD_OUTPUT in apps/api/src/Compatibility.ts) from this Worker's build."

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"

const decodeMappings = (
	mappings: string,
): ReadonlyArray<ReadonlyArray<readonly [number, number | undefined]>> => {
	let source = 0
	return mappings.split(";").map((line) => {
		let column = 0
		const segments: Array<readonly [number, number | undefined]> = []
		for (const segment of line.split(",")) {
			const fields: Array<number> = []
			let value = 0
			let shift = 0
			for (const char of segment) {
				const digit = BASE64.indexOf(char)
				value += (digit & 31) << shift
				if (digit & 32) {
					shift += 5
				} else {
					fields.push(value & 1 ? -(value >>> 1) : value >>> 1)
					value = 0
					shift = 0
				}
			}
			if (fields.length === 0) {
				continue
			}
			column += fields[0] ?? 0
			if (fields.length >= 2) {
				source += fields[1] ?? 0
			}
			segments.push([column, fields.length >= 2 ? source : undefined])
		}
		return segments
	})
}

const contributorOf = (source: string): string => {
	const dependency = source.match(
		/node_modules\/(?:\.bun\/[^/]+\/node_modules\/)?((?:@[^/]+\/)?[^/]+)/,
	)
	return dependency?.[1] ?? source.replace(/^(?:\.\.\/)+/, "")
}

const eagerContributors = (files: ReadonlyArray<string>, top = 12) => {
	const bytesBySource = new Map<string, number>()
	for (const file of files) {
		let map: { readonly sources?: ReadonlyArray<string>; readonly mappings?: string }
		try {
			map = JSON.parse(readFileSync(`${file}.map`, "utf8")) as typeof map
		} catch {
			continue
		}
		const lines = readFileSync(file, "utf8").split("\n")
		decodeMappings(map.mappings ?? "").forEach((segments, index) => {
			segments.forEach(([column, source], at) => {
				if (source === undefined) {
					return
				}
				const span = lines[index]?.slice(column, segments[at + 1]?.[0]) ?? ""
				const key = contributorOf(map.sources?.[source] ?? "unknown")
				bytesBySource.set(key, (bytesBySource.get(key) ?? 0) + Buffer.byteLength(span, "utf8"))
			})
		})
	}
	return [...bytesBySource]
		.toSorted((a, b) => b[1] - a[1])
		.slice(0, top)
		.map(([source, bytes]) => ({ source, bytes }))
}

const probe = async (entry: string, resultFile: string, timeout: number) => {
	const child = spawn(process.execPath, [PROBE, pathToFileURL(entry).href, resultFile], {
		env: probeEnv(),
		stdio: ["ignore", "ignore", "inherit"],
		timeout,
		killSignal: "SIGKILL",
	})
	const [code, signal] = (await once(child, "exit")) as [number | null, NodeJS.Signals | null]
	if (code !== 0) {
		throw new Error(
			`The start-up probe of ${entry} ended with ${signal ?? `exit code ${code}`} instead of a result.`,
		)
	}
	return Schema.decodeSync(ProbeResult)(readFileSync(resultFile, "utf8"))
}

const bytes = (files: ReadonlyArray<string>) =>
	files.reduce((sum, file) => sum + statSync(file).size, 0)

const gzippedBytes = (files: ReadonlyArray<string>) =>
	files.reduce((sum, file) => sum + gzipSync(readFileSync(file)).byteLength, 0)

export const measureBundle = async (
	dir: string,
	entryName: string,
	probeTimeoutMs = PROBE_TIMEOUT_MS,
): Promise<BundleMeasurement> => {
	const root = realpathSync(dir)
	const scratch = mkdtempSync(join(tmpdir(), "checkfu-startup-"))
	try {
		const samples: Array<typeof ProbeResult.Type> = []
		for (let sample = 0; sample < SAMPLES; sample++) {
			samples.push(
				await probe(join(root, entryName), join(scratch, `${sample}.json`), probeTimeoutMs),
			)
		}
		const inBundle = pathToFileURL(root + sep).href
		const eager = (samples[0]?.loaded ?? [])
			.filter((url) => url.startsWith(inBundle))
			.map((url) => fileURLToPath(url))
		const assetFiles = bundleFiles(root).filter((file) => !file.endsWith(".map"))
		return {
			eagerBytes: bytes(eager),
			eagerFiles: eager.map((file) => file.slice(root.length + 1)).toSorted(),
			totalBytes: bytes(assetFiles),
			gzipBytes: gzippedBytes(assetFiles),
			startupCpuMs: Math.min(...samples.map((sample) => sample.cpuMs)),
			harnessSources: harnessSources(root),
			eagerContributors: eagerContributors(eager),
		}
	} finally {
		rmSync(scratch, { recursive: true, force: true })
	}
}

export const WORKER_LIMITS = {
	apiEagerBytes: 1024 * 1024,
	apiStartupEagerBytes: 730 * 1024,
	piHarnessEagerBytes: 1024 * 1024,
	repoEagerBytes: 670 * 1024,
	totalBytes: 16 * 1024 * 1024,
	startupCpuMs: 650,
	tenantWorkerBytes: 400 * 1024,
	repoWorkerBytes: 300 * 1024,
	baselineByteGrowthRatio: 1.1,
	baselineCpuGrowthRatio: 2.5,
	baselineCpuHeadroomMs: 120,
	baseCpuGrowthRatio: 1.5,
	baseCpuHeadroomMs: 40,
} as const

export const maxAllowedStartupCpuMs = (baselineCpuMs: number): number =>
	Math.min(
		WORKER_LIMITS.startupCpuMs,
		Math.max(
			Math.ceil(baselineCpuMs * WORKER_LIMITS.baselineCpuGrowthRatio),
			Math.ceil(baselineCpuMs + WORKER_LIMITS.baselineCpuHeadroomMs),
		),
	)

export const evaluateWorkerBudget = (
	worker: WorkerBundleSpec["name"],
	measured: BundleMeasurement,
	baseline: WorkerBaselineMetric | undefined,
): ReadonlyArray<string> => {
	const violations: Array<string> = []
	if (measured.startupCpuMs > WORKER_LIMITS.startupCpuMs) {
		violations.push(
			`${worker}: startupCpuMs ${measured.startupCpuMs.toFixed(1)}ms exceeded hard cap ${WORKER_LIMITS.startupCpuMs}ms.\n${STARTUP_HELP}\n${describeEager(worker, measured)}`,
		)
	}
	if (measured.totalBytes > WORKER_LIMITS.totalBytes) {
		violations.push(
			`${worker}: totalBytes ${measured.totalBytes} exceeded hard cap ${WORKER_LIMITS.totalBytes}.\n${TOTAL_BYTES_HELP} ${describeMeasured(worker, measured)}`,
		)
	}
	if (worker === "ApiWorker" && measured.eagerBytes > WORKER_LIMITS.apiEagerBytes) {
		violations.push(
			`${worker}: eagerBytes ${measured.eagerBytes} exceeded ${WORKER_LIMITS.apiEagerBytes}. The API runtime must load after startup.\n${describeEager(worker, measured)}`,
		)
	}
	if (worker === "TenantWorker" && measured.gzipBytes > WORKER_LIMITS.tenantWorkerBytes) {
		violations.push(
			`${worker}: gzipBytes ${measured.gzipBytes} exceeded lean TenantDO budget ${WORKER_LIMITS.tenantWorkerBytes} (400 KiB).\n${describeEager(worker, measured)}`,
		)
	}
	if (worker === "RepoWorker" && measured.gzipBytes > WORKER_LIMITS.repoWorkerBytes) {
		violations.push(
			`${worker}: gzipBytes ${measured.gzipBytes} exceeded lean RepoLineageDO budget ${WORKER_LIMITS.repoWorkerBytes} (300 KiB).\n${describeEager(worker, measured)}`,
		)
	}
	if (worker === "PiHarnessWorker") {
		if (measured.harnessSources.length === 0) {
			violations.push(`${worker}: expected harness sources to be bundled in PiHarnessWorker.`)
		}
	} else if (worker === "CodemodeSandboxWorker") {
		if (measured.harnessSources.length === 0) {
			violations.push(`${worker}: expected pi-codemode sources in CodemodeSandboxWorker.`)
		}
		const unexpected = measured.harnessSources.filter(
			(source) => !source.includes("/@earendil-works/pi-codemode/"),
		)
		if (unexpected.length > 0) {
			violations.push(
				`${worker}: unexpected non-codemode harness sources:\n${unexpected.join("\n")}`,
			)
		}
	} else if (measured.harnessSources.length > 0) {
		violations.push(`${HARNESS_SOURCES_HELP}\n${worker}:\n${measured.harnessSources.join("\n")}`)
	}

	if (baseline === undefined) {
		violations.push(
			`${worker}: missing entry in benchmarks/baseline.json workers[]; record its cold-start baseline first.`,
		)
		return violations
	}

	const maxCpuMs = maxAllowedStartupCpuMs(baseline.startup_cpu_ms)
	if (measured.startupCpuMs > maxCpuMs) {
		violations.push(
			`${worker}: startupCpuMs ${measured.startupCpuMs.toFixed(1)}ms regressed past baseline budget ${maxCpuMs}ms (baseline ${baseline.startup_cpu_ms}ms).\n${describeEager(worker, measured)}`,
		)
	}
	const maxEagerBytes = Math.ceil(baseline.eager_bytes * WORKER_LIMITS.baselineByteGrowthRatio)
	if (measured.eagerBytes > maxEagerBytes) {
		violations.push(
			`${worker}: eagerBytes ${measured.eagerBytes} regressed past baseline budget ${maxEagerBytes} (baseline ${baseline.eager_bytes}).\n${describeEager(worker, measured)}`,
		)
	}
	const maxTotalBytes = Math.ceil(baseline.total_bytes * WORKER_LIMITS.baselineByteGrowthRatio)
	if (measured.totalBytes > maxTotalBytes) {
		violations.push(
			`${worker}: totalBytes ${measured.totalBytes} regressed past baseline budget ${maxTotalBytes} (baseline ${baseline.total_bytes}).`,
		)
	}
	return violations
}

/** Start-up CPU a Worker may use over the base commit's bundle measured on the same runner. */
export const maxStartupCpuOverBaseMs = (baseCpuMs: number): number =>
	Math.max(
		Math.ceil(baseCpuMs * WORKER_LIMITS.baseCpuGrowthRatio),
		Math.ceil(baseCpuMs + WORKER_LIMITS.baseCpuHeadroomMs),
	)

/**
 * Compares a Worker's bundle with the base commit's, measured on the same runner. Runner noise
 * cancels out, so start-up CPU is held far tighter than against the committed baseline.
 */
export const evaluateAgainstBase = (
	worker: string,
	measured: BundleMeasurement,
	base: WorkerBaselineMetric | undefined,
): Array<string> => {
	if (base === undefined) {
		return []
	}
	const violations: Array<string> = []
	const maxCpuMs = maxStartupCpuOverBaseMs(base.startup_cpu_ms)
	if (measured.startupCpuMs > maxCpuMs) {
		violations.push(
			`${worker}: startupCpuMs ${measured.startupCpuMs.toFixed(1)}ms regressed past ${maxCpuMs}ms (the base commit's bundle took ${base.startup_cpu_ms}ms on this runner).\n${describeEager(worker, measured)}`,
		)
	}
	const maxEagerBytes = Math.ceil(base.eager_bytes * WORKER_LIMITS.baselineByteGrowthRatio)
	if (measured.eagerBytes > maxEagerBytes) {
		violations.push(
			`${worker}: eagerBytes ${measured.eagerBytes} grew past ${maxEagerBytes} (the base commit's bundle loads ${base.eager_bytes}).\n${describeEager(worker, measured)}`,
		)
	}
	const maxTotalBytes = Math.ceil(base.total_bytes * WORKER_LIMITS.baselineByteGrowthRatio)
	if (measured.totalBytes > maxTotalBytes) {
		violations.push(
			`${worker}: totalBytes ${measured.totalBytes} grew past ${maxTotalBytes} (the base commit's bundle is ${base.total_bytes}).`,
		)
	}
	return violations
}

export const HARNESS_SOURCES_HELP =
	"The API Worker bundled code that belongs to the harness Worker. Import the harness through apps/api/src/Harness/SessionHost.ts, PiCatalog.ts or a type-only import, so the public Worker never loads provider SDKs or Pi."

export const describeEager = (worker: string, measured: BundleMeasurement): string =>
	[
		`${worker}: ${measured.eagerBytes} bytes of eager code in ${measured.eagerFiles.join(", ")}. Largest sources:`,
		...measured.eagerContributors.map(
			({ source, bytes }) => `  ${String(bytes).padStart(9)}  ${source}`,
		),
	].join("\n")

export const TOTAL_BYTES_HELP =
	"Cloudflare's limit for a Worker is 64 MiB uncompressed. One at a quarter of that carries something that is not code: put data in a static asset or storage."

export const STARTUP_HELP =
	"Cloudflare caps global-scope startup at one second (error 10021). In the API Worker sample, CI read about 1.6 times the median upload time, and a past upload read about twice its usual time. The 650 ms CI limit leaves room for variation. Build schemas and layers when the Worker handles a request."

export const describeMeasured = (worker: string, measured: BundleMeasurement): string =>
	`${worker}: start-up ${Math.round(measured.startupCpuMs)} ms of CPU, ${measured.eagerBytes} bytes loaded at start-up, ${measured.totalBytes} bytes in all (${measured.gzipBytes} bytes gzip).`
