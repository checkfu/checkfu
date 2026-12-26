import { agentsSuggestInstructions, evalRunsRetrieve, evalSetsList } from "@checkfu/sdk/fetch"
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

const SetChoice = Schema.Struct({ id: Schema.String, name: Schema.String })

const InstructionArgs = Schema.Struct({
	agent: Schema.String,
	evalSet: Schema.NullOr(Schema.String),
})

const withCases = <T extends Omit<RunTotals, "answered" | "waiting">>(run: T | null) =>
	run === null
		? Effect.succeed(null)
		: run.status === "completed" && run.summary.passed > 0
			? Effect.succeed({ ...run, answered: true, waiting: null })
			: Effect.tryPromise({
					try: (signal) =>
						apiRequest(evalRunsRetrieve, { path: { eval_run_id: run.eval_run_id }, signal }),
					catch: collectionError,
				}).pipe(
					Effect.map(({ results }) => ({
						answered:
							run.status === "running" ||
							results.some(({ run_status }) => run_status === "completed"),
						waiting:
							results.find(({ waiting_reason }) => waiting_reason !== undefined)?.waiting_reason ??
							null,
					})),
					// A run that cannot be read is shown by its totals.
					Effect.orElseSucceed(() => ({ answered: true, waiting: null })),
					Effect.map((cases) => ({ ...run, ...cases })),
				)

export class SuggestInstructions extends Query.Service<SuggestInstructions>()(
	"dashboard/SuggestInstructions",
	{
		args: InstructionArgs,
		success: InstructionChanges,
		error: CollectionError,
		staleTime: 0,
		tags: [SuggestionsChanged],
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
			return {
				agent_version,
				baseline: yield* withCases(baseline),
				data: yield* Effect.forEach(
					data,
					(change) => Effect.map(withCases(change.test), (test) => ({ ...change, test })),
					{ concurrency: 4 },
				),
			}
		}),
	)
}

/** The newest eval sets, to pick one to test changes on. */
export class ListSetChoices extends Query.Service<ListSetChoices>()("dashboard/ListSetChoices", {
	args: Schema.Struct({}),
	success: Schema.Array(SetChoice),
	error: CollectionError,
	staleTime: 0,
	tags: [SuggestionsChanged],
}) {
	static readonly layer = this.toLayer(() =>
		Effect.tryPromise({
			try: async (signal) =>
				(await apiRequest(evalSetsList, { query: { limit: 100 }, signal })).data,
			catch: collectionError,
		}),
	)
}
