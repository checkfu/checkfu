import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import * as Schema from "effect/Schema"
import { describe, expect, it } from "vitest"
import { checkCodebaseMetricsAgainstBaseline, collectCodebaseMetrics } from "./CodebaseMetrics.ts"
import { benchmarkFanInSettlement, benchmarkStatWalk } from "./Run.ts"
import { benchmarkRepoGc } from "./RepoGc.ts"
import { BenchmarkBaselineJson, RepoGcSample } from "./Schema.ts"

describe("Checkfu benchmark suite", () => {
	it("walks files while skipping dependency caches and detects single-file edits", () => {
		const sample = benchmarkStatWalk(200, 40)
		expect(sample.file_count).toBe(200)
		expect(sample.excluded_dir_files).toBe(40)
		expect(sample.dirty_detected).toBe(1)
		expect(sample.cold_ms).toBeGreaterThanOrEqual(0)
		expect(sample.warm_ms).toBeGreaterThanOrEqual(0)
	})

	it("measures 50-session settlement fan-in cleanly", async () => {
		const fanIn = await benchmarkFanInSettlement(50)
		expect(fanIn.sessions).toBe(50)
		expect(fanIn.p95_ms).toBeGreaterThanOrEqual(fanIn.p50_ms)
		expect(fanIn.max_ms).toBeGreaterThanOrEqual(fanIn.p95_ms)
	})

	it("validates benchmarks/baseline.json against BenchmarkBaseline schema and required workers", () => {
		const raw = readFileSync(resolve(import.meta.dirname, "../../benchmarks/baseline.json"), "utf8")
		const parsed = Schema.decodeSync(BenchmarkBaselineJson)(raw)
		expect(parsed.schema_version).toBe(1)
		expect(parsed.workers.map((worker) => worker.name)).toEqual([
			"ApiWorker",
			"PiHarnessWorker",
			"CodemodeSandboxWorker",
			"TenantWorker",
			"RepoWorker",
		])
		for (const worker of parsed.workers) {
			expect(worker.total_bytes).toBeGreaterThan(0)
			expect(worker.eager_bytes).toBeGreaterThan(0)
			expect(worker.startup_cpu_ms).toBeGreaterThan(0)
		}
		expect(parsed.stat_walk_50k.file_count).toBe(50_000)
		expect(parsed.stat_walk_50k.dirty_detected).toBe(1)
		expect(parsed.fan_in_50_sessions.sessions).toBe(50)
		expect(parsed.prompt_cache).toBeDefined()
		expect(parsed.prompt_cache?.min_cached_token_share).toBeGreaterThan(0.5)
		expect(parsed.codebase).toBeDefined()
		if (parsed.codebase !== undefined) {
			const measured = collectCodebaseMetrics()
			expect(checkCodebaseMetricsAgainstBaseline(measured, parsed.codebase)).toEqual([])
		}
	})

	it("flags regressions in codebase baseline ratchets", () => {
		const baseline = {
			ts_source_lines: 200_000,
			ts_test_lines: 200_000,
			durable_object_classes: 18,
			files_mentioning_harness: 140,
			in_memory_store_doubles: 7,
			openapi_json_copies: 3,
			pi_own_test_lines: 800,
			api_workerd_test_line_share: 0.32,
		}
		expect(checkCodebaseMetricsAgainstBaseline(baseline, baseline)).toEqual([])
		const violations = checkCodebaseMetricsAgainstBaseline(
			{
				...baseline,
				durable_object_classes: 19,
				files_mentioning_harness: 141,
				in_memory_store_doubles: 8,
				openapi_json_copies: 4,
				pi_own_test_lines: 700,
				api_workerd_test_line_share: 0.25,
			},
			baseline,
		)
		expect(violations).toHaveLength(6)
	})
})

it.each(["reopened", "warm"] as const)(
	"protects fork and grant uploads on a %s SQLite connection after a failed collection",
	async (mode) => {
		const trial = Schema.decodeSync(RepoGcSample)(await benchmarkRepoGc(16, mode, true))
		expect(trial).toMatchObject({
			live_refs: 2,
			live_commits: 17,
			deleted_commits: 4,
			deleted_blobs: 4,
			pending_before: 6,
			pending_after: 2,
			fake_r2_batches: 1,
			fake_r2_keys: 4,
		})
		expect(trial.sqlite_bytes).toBeGreaterThan(0)
		expect(trial.rows_returned).toBeGreaterThan(17)
		expect(trial.lock_hold_ms).toBeGreaterThanOrEqual(trial.mark_scan_ms)
	},
)
