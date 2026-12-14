import { execFileSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import * as Schema from "effect/Schema"
import { BenchmarkBaselineJson } from "./Schema.ts"
import type { CodebaseMetrics } from "./Schema.ts"

export const REPO_ROOT = resolve(import.meta.dirname, "../..")
export const BASELINE_PATH = resolve(REPO_ROOT, "benchmarks/baseline.json")

/** Small tolerance on workerd test-line share so unrelated unit test additions do not spuriously fail CI. */
const WORKERD_SHARE_TOLERANCE = 0.01

const isTypeScriptFile = (filePath: string): boolean => /\.(?:ts|tsx)$/u.test(filePath)

const isTestFile = (filePath: string): boolean =>
	/(?:^|\/)(?:test|tests|__tests__)\//u.test(filePath) ||
	/\.(?:test|workerd)\.(?:ts|tsx)$/u.test(filePath)

const isWorkspaceCodePath = (filePath: string): boolean =>
	/^(?:apps|packages|tools)\//u.test(filePath)

const isHandWrittenAppOrPackageSrc = (filePath: string): boolean =>
	/^(?:apps|packages)\/[^/]+\/src\//u.test(filePath) && !filePath.includes("/generated/")

const countLines = (content: string): number =>
	content.length === 0 ? 0 : content.split("\n").length

/** Measures all tracked codebase simplification metrics against git-tracked files. */
export const collectCodebaseMetrics = (repoRoot: string = REPO_ROOT): CodebaseMetrics => {
	const tracked = execFileSync("git", ["ls-files"], {
		cwd: repoRoot,
		encoding: "utf8",
	})
		.split(/\r?\n/u)
		.filter((line) => line.length > 0)

	let tsSourceLines = 0
	let tsTestLines = 0
	let durableObjectClasses = 0
	let filesMentioningHarness = 0
	let inMemoryStoreDoubles = 0
	let openapiJsonCopies = 0
	let piOwnTestLines = 0
	let apiTestLines = 0
	let apiWorkerdTestLines = 0

	for (const relPath of tracked) {
		if (/(?:^|\/)openapi\.json$/u.test(relPath)) {
			openapiJsonCopies += 1
		}
		if (/^apps\/api\/src\/.*(?:Store|Client)Memory\.ts$/u.test(relPath)) {
			inMemoryStoreDoubles += 1
		}
		if (!isTypeScriptFile(relPath)) {
			continue
		}

		const source = readFileSync(resolve(repoRoot, relPath), "utf8")
		const lineCount = countLines(source)

		if (isWorkspaceCodePath(relPath)) {
			if (isTestFile(relPath)) {
				tsTestLines += lineCount
			} else {
				tsSourceLines += lineCount
			}
		}

		if (isHandWrittenAppOrPackageSrc(relPath) && /harness/iu.test(source)) {
			filesMentioningHarness += 1
		}

		if (relPath.startsWith("apps/api/src/")) {
			const cfClasses = source.matchAll(/export class \w+ extends Cloudflare\.DurableObject/gu)
			for (const _ of cfClasses) {
				durableObjectClasses += 1
			}
			const declaredClasses = source.matchAll(/host\.declare\(\s*(?:"[^"]+"|[A-Z0-9_]+)/gu)
			for (const _ of declaredClasses) {
				durableObjectClasses += 1
			}
		}

		if (relPath.startsWith("packages/pi/test/")) {
			piOwnTestLines += lineCount
		}
		if (relPath.startsWith("apps/api/test/")) {
			apiTestLines += lineCount
			if (relPath.startsWith("apps/api/test/workerd/")) {
				apiWorkerdTestLines += lineCount
			}
		}
	}

	const apiWorkerdShare =
		apiTestLines === 0 ? 0 : Number((apiWorkerdTestLines / apiTestLines).toFixed(4))

	return {
		ts_source_lines: tsSourceLines,
		ts_test_lines: tsTestLines,
		durable_object_classes: durableObjectClasses,
		files_mentioning_harness: filesMentioningHarness,
		in_memory_store_doubles: inMemoryStoreDoubles,
		openapi_json_copies: openapiJsonCopies,
		pi_own_test_lines: piOwnTestLines,
		api_workerd_test_line_share: apiWorkerdShare,
	}
}

/** Compares measured codebase metrics against the committed baseline ratchets. */
export const checkCodebaseMetricsAgainstBaseline = (
	measured: CodebaseMetrics,
	baseline: CodebaseMetrics,
): ReadonlyArray<string> => {
	const violations: Array<string> = []

	if (measured.durable_object_classes > baseline.durable_object_classes) {
		violations.push(
			`durable_object_classes increased from ${baseline.durable_object_classes} to ${measured.durable_object_classes}`,
		)
	}
	if (measured.files_mentioning_harness > baseline.files_mentioning_harness) {
		violations.push(
			`files_mentioning_harness increased from ${baseline.files_mentioning_harness} to ${measured.files_mentioning_harness}`,
		)
	}
	if (measured.in_memory_store_doubles > baseline.in_memory_store_doubles) {
		violations.push(
			`in_memory_store_doubles increased from ${baseline.in_memory_store_doubles} to ${measured.in_memory_store_doubles}`,
		)
	}
	if (measured.openapi_json_copies > baseline.openapi_json_copies) {
		violations.push(
			`openapi_json_copies increased from ${baseline.openapi_json_copies} to ${measured.openapi_json_copies}`,
		)
	}
	if (measured.pi_own_test_lines < baseline.pi_own_test_lines) {
		violations.push(
			`pi_own_test_lines dropped from ${baseline.pi_own_test_lines} to ${measured.pi_own_test_lines}`,
		)
	}
	const minWorkerdShare = Math.max(
		0,
		Number((baseline.api_workerd_test_line_share - WORKERD_SHARE_TOLERANCE).toFixed(4)),
	)
	if (measured.api_workerd_test_line_share < minWorkerdShare) {
		violations.push(
			`api_workerd_test_line_share dropped from ${baseline.api_workerd_test_line_share} to ${measured.api_workerd_test_line_share} (min ${minWorkerdShare})`,
		)
	}

	return violations
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename

if (isMain) {
	const args = new Set(process.argv.slice(2))
	const measured = collectCodebaseMetrics(REPO_ROOT)

	if (args.has("--write")) {
		const raw = readFileSync(BASELINE_PATH, "utf8")
		const parsed = Schema.decodeSync(BenchmarkBaselineJson)(raw)
		const updated = {
			...parsed,
			codebase: measured,
		}
		writeFileSync(BASELINE_PATH, `${Schema.encodeSync(BenchmarkBaselineJson)(updated)}\n`, "utf8")
		process.stdout.write(
			`Updated benchmarks/baseline.json codebase metrics:\n${JSON.stringify(measured, null, 2)}\n`,
		)
	} else if (args.has("--check")) {
		const raw = readFileSync(BASELINE_PATH, "utf8")
		const parsed = Schema.decodeSync(BenchmarkBaselineJson)(raw)
		if (parsed.codebase === undefined) {
			process.stderr.write(
				"codebase-metrics: benchmarks/baseline.json is missing the codebase section.\n",
			)
			process.exit(1)
		}
		const violations = checkCodebaseMetricsAgainstBaseline(measured, parsed.codebase)
		if (violations.length > 0) {
			for (const violation of violations) {
				process.stderr.write(`codebase-metrics: ${violation}\n`)
			}
			process.exit(1)
		}
		process.stdout.write(
			`codebase-metrics: ok (do=${measured.durable_object_classes}, harness_files=${measured.files_mentioning_harness}, doubles=${measured.in_memory_store_doubles}, openapi=${measured.openapi_json_copies}, pi_tests=${measured.pi_own_test_lines}, workerd_share=${measured.api_workerd_test_line_share})\n`,
		)
	} else {
		process.stdout.write(`${JSON.stringify(measured, null, 2)}\n`)
	}
}
