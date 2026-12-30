import { agentsSuggestInstructions, evalRunsRetrieve } from "@checkfu/sdk/fetch"
import { Query } from "effect/ui"
import { Effect, Schema } from "effect"
import { apiRequest } from "../api.ts"
import { CollectionError, collectionError } from "./Collection.ts"

/** Asked again once a suggestion is tested or applied. */
export const SuggestionsChanged = Query.Tag("dashboard/SuggestionsChanged")

const RunTotals = Schema.Struct({
	eval_run_id: Schema.String,
	status: Schema.Literals(["running", "completed"]),
	summary: Schema.Struct({ cases: Schema.Finite, passed: Schema.Finite, settled: Schema.Finite }),
	/** False when the run stopped and no case of it finished, so it says nothing about the instructions. */
	answered: Schema.Boolean,
	/** Why a running run has no result yet, when it waits for more than its cases. */
	waiting: Schema.NullOr(Schema.String),
})
export type RunTotals = typeof RunTotals.Type

const InstructionChange = Schema.Struct({
	issue_id: Schema.String,
	error_type: Schema.String,
	change: Schema.String,
	system: Schema.String,
	test: Schema.NullOr(
		Schema.Struct({
			...RunTotals.fields,
			better: Schema.Literals(["suggestion", "current", "tie", "undecided"]),
		}),
	),
})
export type InstructionChange = typeof InstructionChange.Type

const InstructionChanges = Schema.Struct({
	agent_version: Schema.Finite,
	baseline: Schema.NullOr(RunTotals),
	data: Schema.Array(InstructionChange),
})

const InstructionArgs = Schema.Struct({
	agent: Schema.String,
	evalSet: Schema.NullOr(Schema.String),
})

const readCases = (id: string) =>
	Effect.tryPromise({
		try: (signal) => apiRequest(evalRunsRetrieve, { path: { eval_run_id: id }, signal }),
		catch: collectionError,
	}).pipe(
		Effect.map(({ results }) => ({
			answered: results.some(({ run_status }) => run_status === "completed"),
			waiting:
				results.find(({ waiting_reason }) => waiting_reason !== undefined)?.waiting_reason ?? null,
		})),
		// A run that cannot be read is shown by its totals.
		Effect.orElseSucceed(() => ({ answered: true, waiting: null })),
		Effect.map((cases) => [id, cases] as const),
	)

export class SuggestInstructions extends Query.Service<SuggestInstructions>()(
	"dashboard/SuggestInstructions",
	{
		args: InstructionArgs,
		success: InstructionChanges,
		error: CollectionError,
		staleTime: 0,
		tags: [SuggestionsChanged],
		refetchInterval: (result) =>
			result._tag === "Success" &&
			(result.value.baseline?.status === "running" ||
				result.value.data.some(({ test }) => test?.status === "running"))
				? "5 seconds"
				: undefined,
	},
) {
	static readonly layer = this.toLayer(({ agent, evalSet }) =>
		Effect.gen(function* () {
			const { agent_version, baseline, data } = yield* Effect.tryPromise({
				try: (signal) =>
					apiRequest(agentsSuggestInstructions, {
						path: { agent_id: agent },
						...(evalSet === null ? {} : { query: { eval_set_id: evalSet } }),
						signal,
					}),
				catch: collectionError,
			})
			const ids = new Set<string>()
			for (const run of [baseline, ...data.map(({ test }) => test)]) {
				if (run !== null && (run.status === "running" || run.summary.passed === 0)) {
					ids.add(run.eval_run_id)
				}
			}
			const cases = new Map(yield* Effect.forEach(ids, readCases, { concurrency: 4 }))
			const withCases = <T extends Omit<RunTotals, "answered" | "waiting">>(run: T | null) => {
				if (run === null) {
					return null
				}
				const detail = cases.get(run.eval_run_id)
				return {
					...run,
					answered: run.status === "running" || detail?.answered !== false,
					waiting: detail?.waiting ?? null,
				}
			}
			return {
				agent_version,
				baseline: withCases(baseline),
				data: data.map((change) => ({ ...change, test: withCases(change.test) })),
			}
		}),
	)
}
