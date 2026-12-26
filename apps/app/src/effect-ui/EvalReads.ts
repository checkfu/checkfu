import {
	evalRunsCompare,
	evalRunsRetrieve,
	evalSetsList,
	evalSetsRetrieve,
	evalSetsRunsList,
} from "@checkfu/sdk/fetch"
import { Command, Query } from "effect/ui"
import { Effect, Option, Schema } from "effect"
import { apiRequest } from "../api.ts"
import { CollectionError, collectionError } from "./Collection.ts"
import { valueOf } from "./query-result.ts"

export const EvalsChanged = Query.Tag("dashboard/EvalsChanged")

const UnpricedRequests = Schema.Finite.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0)))
const Summary = Schema.Struct({
	cases: Schema.Finite,
	settled: Schema.Finite,
	passed: Schema.Finite,
	failed: Schema.Finite,
	pass_rate: Schema.NullOr(Schema.Finite),
	input_tokens: Schema.Finite,
	output_tokens: Schema.Finite,
	cost_micro_usd: Schema.Finite,
	unpriced_requests: UnpricedRequests,
	p50_latency_ms: Schema.NullOr(Schema.Finite),
	p90_latency_ms: Schema.NullOr(Schema.Finite),
})
export type EvalSummary = typeof Summary.Type

const SetRow = Schema.Struct({
	id: Schema.String,
	name: Schema.String,
	version: Schema.Finite,
	case_count: Schema.Finite,
	updated_at: Schema.String,
})
export type EvalSetRow = typeof SetRow.Type

const Grader = Schema.Struct({
	type: Schema.String,
	rubric: Schema.optionalKey(Schema.String),
})
const EvalSet = Schema.Struct({
	id: Schema.String,
	name: Schema.String,
	version: Schema.Finite,
	cases: Schema.Array(
		Schema.Struct({
			id: Schema.String,
			input: Schema.String,
			expected: Schema.optionalKey(Schema.String),
		}),
	),
	graders: Schema.Array(Grader),
})
export type EvalSet = typeof EvalSet.Type

const Version = {
	agent_version: Schema.Finite,
	system: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
}
const RunRow = Schema.Struct({
	id: Schema.String,
	agent_id: Schema.String,
	...Version,
	eval_set_version: Schema.Finite,
	status: Schema.Literals(["running", "completed"]),
	summary: Schema.NullOr(Summary),
	created_at: Schema.String,
})
export type EvalRunRow = typeof RunRow.Type

const Grade = Schema.Struct({
	type: Schema.String,
	passed: Schema.Boolean,
	reason: Schema.NullOr(Schema.String),
})
const CaseResult = Schema.Struct({
	case_id: Schema.String,
	session_id: Schema.NullOr(Schema.String),
	passed: Schema.NullOr(Schema.Boolean),
	waiting_reason: Schema.optionalKey(Schema.String),
	grades: Schema.Array(Grade),
	text: Schema.NullOr(Schema.String),
	latency_ms: Schema.NullOr(Schema.Finite),
	cost_micro_usd: Schema.NullOr(Schema.Finite),
	unpriced_requests: UnpricedRequests,
})
export type EvalCaseResult = typeof CaseResult.Type
const EvalRun = Schema.Struct({
	...RunRow.fields,
	eval_set_id: Schema.String,
	summary: Summary,
	results: Schema.Array(CaseResult),
})
export type EvalRun = typeof EvalRun.Type

const Side = Schema.Struct({
	eval_run_id: Schema.String,
	...Version,
	summary: Summary,
})
const Comparison = Schema.Struct({
	base: Side,
	other: Side,
	better: Schema.Literals(["base", "other", "tie", "undecided"]),
	cases: Schema.Array(
		Schema.Struct({
			case_id: Schema.String,
			base_passed: Schema.NullOr(Schema.Boolean),
			other_passed: Schema.NullOr(Schema.Boolean),
		}),
	),
})
export type EvalComparison = typeof Comparison.Type

/** How often a page reads a run that is still going. */
const WHILE_RUNNING = "5 seconds"

const page = <S extends Schema.Top>(row: S) =>
	Schema.Struct({
		rows: Schema.Array(row),
		cursor: Schema.NullOr(Schema.String),
		next: Schema.NullOr(Schema.String),
	})
const SetPage = page(SetRow)
const RunPage = page(RunRow)
const nextPage = (
	{ next }: { readonly next: string | null },
	pages: ReadonlyArray<{ readonly cursor: string | null }>,
) =>
	next === null || next.trim() === "" || pages.some(({ cursor }) => cursor === next)
		? Option.none()
		: Option.some(next)

export class ListEvalSets extends Query.InfiniteService<ListEvalSets>()("dashboard/ListEvalSets", {
	args: Schema.Struct({}),
	page: SetPage,
	tags: [EvalsChanged],
	items: (result: typeof SetPage.Type) => result.rows,
	key: ({ id }) => id,
	cursor: Schema.String,
	next: nextPage,
	error: CollectionError,
	staleTime: 0,
}) {
	static readonly layer = this.toLayer((_, cursor) =>
		Effect.tryPromise({
			try: async (signal) => {
				const at = Option.getOrUndefined(cursor)
				const response = await apiRequest(evalSetsList, {
					query: at === undefined ? {} : { page: at },
					signal,
				})
				return { rows: response.data, cursor: at ?? null, next: response.next_page }
			},
			catch: collectionError,
		}),
	)
}

export class ReadEvalSet extends Query.Service<ReadEvalSet>()("dashboard/ReadEvalSet", {
	args: Schema.Struct({ id: Schema.String }),
	success: EvalSet,
	tags: [EvalsChanged],
	error: CollectionError,
	staleTime: 0,
}) {
	static readonly layer = this.toLayer(({ id }) =>
		Effect.tryPromise({
			try: (signal) => apiRequest(evalSetsRetrieve, { path: { eval_set_id: id }, signal }),
			catch: collectionError,
		}),
	)
}

export class ListEvalRuns extends Query.InfiniteService<ListEvalRuns>()("dashboard/ListEvalRuns", {
	args: Schema.Struct({ id: Schema.String }),
	page: RunPage,
	tags: [EvalsChanged],
	items: (result: typeof RunPage.Type) => result.rows,
	key: ({ id }) => id,
	cursor: Schema.String,
	next: nextPage,
	error: CollectionError,
	staleTime: 0,
	refetchInterval: (result) =>
		valueOf(result)?.some(({ rows }) => rows.some(({ status }) => status === "running")) === true
			? WHILE_RUNNING
			: undefined,
}) {
	static readonly layer = this.toLayer(({ id }, cursor) =>
		Effect.tryPromise({
			try: async (signal) => {
				const at = Option.getOrUndefined(cursor)
				const response = await apiRequest(evalSetsRunsList, {
					path: { eval_set_id: id },
					query: at === undefined ? {} : { page: at },
					signal,
				})
				return { rows: response.data, cursor: at ?? null, next: response.next_page }
			},
			catch: collectionError,
		}),
	)
}

export class ReadEvalRun extends Query.Service<ReadEvalRun>()("dashboard/ReadEvalRun", {
	args: Schema.Struct({ id: Schema.String }),
	success: EvalRun,
	tags: [EvalsChanged],
	error: CollectionError,
	staleTime: 0,
	refetchInterval: (result) => (valueOf(result)?.status === "running" ? WHILE_RUNNING : undefined),
}) {
	static readonly layer = this.toLayer(({ id }) =>
		Effect.tryPromise({
			try: (signal) => apiRequest(evalRunsRetrieve, { path: { eval_run_id: id }, signal }),
			catch: collectionError,
		}),
	)
}

export class CompareEvalRuns extends Query.Service<CompareEvalRuns>()("dashboard/CompareEvalRuns", {
	args: Schema.Struct({ id: Schema.String, with: Schema.String }),
	success: Comparison,
	tags: [EvalsChanged],
	error: CollectionError,
	staleTime: 0,
	refetchInterval: (result) =>
		valueOf(result)?.better === "undecided" ? WHILE_RUNNING : undefined,
}) {
	static readonly layer = this.toLayer(({ id, with: other }) =>
		Effect.tryPromise({
			try: (signal) =>
				apiRequest(evalRunsCompare, {
					path: { eval_run_id: id },
					query: { with: other },
					signal,
				}),
			catch: collectionError,
		}),
	)
}

export class RefreshEvals extends Command.Service<RefreshEvals>()("dashboard/RefreshEvals", {
	args: Schema.Struct({}),
	invalidates: () => [EvalsChanged],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}
