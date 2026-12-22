import * as Schema from "effect/Schema"

const NonNegativeNumber = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))
const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

const WorkerBundleMetric = Schema.Struct({
	name: Schema.String,
	total_bytes: NonNegativeInt,
	eager_bytes: NonNegativeInt,
	startup_cpu_ms: NonNegativeNumber,
})

export type WorkerBundleMetric = typeof WorkerBundleMetric.Type

const StatWalkMetric = Schema.Struct({
	file_count: NonNegativeInt,
	excluded_dir_files: NonNegativeInt,
	cold_ms: NonNegativeNumber,
	warm_ms: NonNegativeNumber,
	dirty_detected: NonNegativeInt,
	budget_ms: NonNegativeNumber,
})

const FanInMetric = Schema.Struct({
	sessions: NonNegativeInt,
	p50_ms: NonNegativeNumber,
	p95_ms: NonNegativeNumber,
	max_ms: NonNegativeNumber,
	total_ms: NonNegativeNumber,
})

const MachineStartMetric = Schema.Struct({
	restored_setup_ms: NonNegativeNumber,
	restored_setup_budget_ms: NonNegativeNumber,
	first_command_cold_ms: NonNegativeNumber,
	first_command_cold_budget_ms: NonNegativeNumber,
	first_command_after_sleep_ms: NonNegativeNumber,
	first_command_after_sleep_budget_ms: NonNegativeNumber,
})

const PromptCacheMetric = Schema.Struct({
	min_cached_token_share: NonNegativeNumber,
	min_cross_session_prefix_cached_tokens: NonNegativeInt,
	long_history_turns: NonNegativeInt,
	compactions: NonNegativeInt,
})

export const CodebaseMetrics = Schema.Struct({
	ts_source_lines: NonNegativeInt,
	ts_test_lines: NonNegativeInt,
	durable_object_classes: NonNegativeInt,
	files_mentioning_harness: NonNegativeInt,
	in_memory_store_doubles: NonNegativeInt,
	openapi_json_copies: NonNegativeInt,
	pi_own_test_lines: NonNegativeInt,
	api_workerd_test_line_share: NonNegativeNumber,
})

export type CodebaseMetrics = typeof CodebaseMetrics.Type

const LiveStageMetrics = Schema.Struct({
	stage: Schema.String,
	cold_do_activation_ms: Schema.NullOr(NonNegativeNumber),
	long_turn_steps: Schema.NullOr(NonNegativeInt),
	long_turn_duration_ms: Schema.NullOr(NonNegativeNumber),
	checkpoint_ms: Schema.NullOr(NonNegativeNumber),
	wake_ms: Schema.NullOr(NonNegativeNumber),
	kill_mid_turn_recovery_ms: Schema.NullOr(NonNegativeNumber),
	idle_24h_sqlite_bytes: Schema.NullOr(NonNegativeInt),
})

export const BenchmarkBaseline = Schema.Struct({
	schema_version: Schema.Literal(1),
	phase: Schema.String,
	git_sha: Schema.String,
	measured_at: Schema.String,
	host: Schema.Struct({
		platform: Schema.String,
		arch: Schema.String,
		runtime: Schema.String,
	}),
	workers: Schema.Array(WorkerBundleMetric),
	stat_walk_50k: StatWalkMetric,
	fan_in_50_sessions: FanInMetric,
	prompt_cache: Schema.optionalKey(PromptCacheMetric),
	machine_start: Schema.optionalKey(MachineStartMetric),
	codebase: Schema.optionalKey(CodebaseMetrics),
	live_stage: Schema.NullOr(LiveStageMetrics),
})

export type BenchmarkBaseline = typeof BenchmarkBaseline.Type
export const BenchmarkBaselineJson = Schema.fromJsonString(BenchmarkBaseline, { space: "\t" })

export const RepoGcSample = Schema.Struct({
	page_cache: Schema.Literals(["reopened", "warm"]),
	history: NonNegativeInt,
	live_refs: NonNegativeInt,
	live_commits: NonNegativeInt,
	deleted_commits: NonNegativeInt,
	deleted_blobs: NonNegativeInt,
	sqlite_bytes: NonNegativeInt,
	sqlite_free_bytes_after: NonNegativeInt,
	sql_statements: NonNegativeInt,
	rows_returned: NonNegativeInt,
	pending_before: NonNegativeInt,
	pending_after: NonNegativeInt,
	fake_r2_batches: NonNegativeInt,
	fake_r2_keys: NonNegativeInt,
	lock_wait_ms: NonNegativeNumber,
	lock_hold_ms: NonNegativeNumber,
	mark_scan_ms: NonNegativeNumber,
})
export type RepoGcSample = typeof RepoGcSample.Type
