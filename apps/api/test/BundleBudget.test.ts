import { describe, expect, it } from "vitest"
import {
	WORKER_BUNDLE_SPECS,
	WORKER_LIMITS,
	evaluateAgainstBase,
	evaluateWorkerBudget,
	loadWorkerBaselines,
	maxAllowedStartupCpuMs,
	maxStartupCpuOverBaseMs,
	toWorkerBaselineMetric,
} from "./workerd/BundleBudget.ts"
import type { BundleMeasurement } from "./workerd/BundleBudget.ts"

const makeMeasurement = (overrides?: Partial<BundleMeasurement>): BundleMeasurement => ({
	eagerBytes: 200_000,
	eagerFiles: ["index.js"],
	totalBytes: 250_000,
	gzipBytes: 90_000,
	startupCpuMs: 50,
	harnessSources: [],
	eagerContributors: [{ source: "effect", bytes: 150_000 }],
	...overrides,
})

describe("Worker cold-start and bundle regression budgets", () => {
	it("holds a Worker to its base commit's bundle measured on the same runner, tighter than the committed baseline", () => {
		const base = {
			name: "ApiWorker",
			total_bytes: 4_000_000,
			eager_bytes: 600_000,
			startup_cpu_ms: 60,
		}
		expect(maxStartupCpuOverBaseMs(60)).toBe(100)
		expect(maxStartupCpuOverBaseMs(200)).toBe(300)
		expect(maxStartupCpuOverBaseMs(60)).toBeLessThan(maxAllowedStartupCpuMs(60))
		const same = makeMeasurement({ totalBytes: 4_000_000, eagerBytes: 600_000, startupCpuMs: 60 })
		expect(evaluateAgainstBase("ApiWorker", same, base)).toEqual([])
		expect(evaluateAgainstBase("ApiWorker", same, undefined)).toEqual([])

		const grown = evaluateAgainstBase(
			"ApiWorker",
			makeMeasurement({ totalBytes: 4_400_001, eagerBytes: 660_001, startupCpuMs: 101 }),
			base,
		)
		expect(grown).toHaveLength(3)
		expect(grown[0]).toContain("the base commit's bundle took 60ms on this runner")
		expect(grown[1]).toContain("eagerBytes 660001 grew past 660000")
		expect(grown[2]).toContain("totalBytes 4400001 grew past 4400000")
	})

	it("loads committed baselines for every deployed API Worker from benchmarks/baseline.json", () => {
		const baselines = loadWorkerBaselines()
		for (const spec of WORKER_BUNDLE_SPECS) {
			const entry = baselines.get(spec.name)
			expect(entry, `missing baseline for ${spec.name}`).toBeDefined()
			expect(entry?.total_bytes).toBeGreaterThan(0)
			expect(entry?.eager_bytes).toBeGreaterThan(0)
			expect(entry?.startup_cpu_ms).toBeGreaterThan(0)
		}
	})

	it("accepts measurements matching committed baselines and formats metrics deterministically", () => {
		const baselines = loadWorkerBaselines()
		for (const spec of WORKER_BUNDLE_SPECS) {
			const baseline = baselines.get(spec.name)
			expect(baseline).toBeDefined()
			if (baseline === undefined) {
				continue
			}
			const measured = makeMeasurement({
				totalBytes: baseline.total_bytes,
				eagerBytes: baseline.eager_bytes,
				gzipBytes: Math.min(200_000, baseline.total_bytes),
				startupCpuMs: baseline.startup_cpu_ms,
				harnessSources:
					spec.name === "PiHarnessWorker"
						? ["node_modules/@earendil-works/pi-durable/dist/index.js"]
						: spec.name === "CodemodeSandboxWorker"
							? ["node_modules/@earendil-works/pi-codemode/dist/index.js"]
							: [],
			})
			expect(evaluateWorkerBudget(spec.name, measured, baseline)).toEqual([])
			expect(toWorkerBaselineMetric(spec.name, measured)).toEqual(baseline)
		}
	})

	it("fails when a Worker is missing from baseline, regresses in cold-start CPU or bytes, or breaks lean Worker gzip limits", () => {
		const missing = evaluateWorkerBudget("TenantWorker", makeMeasurement(), undefined)
		expect(missing.some((msg) => msg.includes("missing entry in benchmarks/baseline.json"))).toBe(
			true,
		)

		const tenantBaseline = {
			name: "TenantWorker",
			total_bytes: 750_000,
			eager_bytes: 750_000,
			startup_cpu_ms: 80,
		}
		const cpuLimit = maxAllowedStartupCpuMs(tenantBaseline.startup_cpu_ms)
		expect(cpuLimit).toBeLessThan(WORKER_LIMITS.startupCpuMs)

		const regressed = evaluateWorkerBudget(
			"TenantWorker",
			makeMeasurement({
				totalBytes: 900_000,
				eagerBytes: 900_000,
				gzipBytes: WORKER_LIMITS.tenantWorkerBytes + 1,
				startupCpuMs: cpuLimit + 1,
				harnessSources: ["node_modules/@earendil-works/pi-ai/dist/index.js"],
			}),
			tenantBaseline,
		)
		expect(regressed.some((msg) => msg.includes("lean TenantDO budget"))).toBe(true)
		expect(regressed.some((msg) => msg.includes("startupCpuMs"))).toBe(true)
		expect(regressed.some((msg) => msg.includes("eagerBytes"))).toBe(true)
		expect(regressed.some((msg) => msg.includes("totalBytes"))).toBe(true)
		expect(regressed.some((msg) => msg.includes("bundled code that belongs to the harness"))).toBe(
			true,
		)

		const repoOverGzip = evaluateWorkerBudget(
			"RepoWorker",
			makeMeasurement({
				totalBytes: 685_000,
				eagerBytes: 685_000,
				gzipBytes: WORKER_LIMITS.repoWorkerBytes + 1,
				startupCpuMs: 100,
			}),
			{
				name: "RepoWorker",
				total_bytes: 685_000,
				eager_bytes: 685_000,
				startup_cpu_ms: 100,
			},
		)
		expect(repoOverGzip.some((msg) => msg.includes("lean RepoLineageDO budget"))).toBe(true)
	})
})
