import { automationsRunsList, automationsRunsRetrieve } from "@checkfu/sdk/fetch"
import { Command, Query } from "effect/ui"
import { Effect, Option, Schema } from "effect"
import type { AsyncResult } from "effect/reactivity"
import {
	AutomationRunIncoming,
	AutomationRunFirstTurnStatus,
	AutomationRunRecoveryBranch,
	AutomationRunStatus,
	AutomationRunStep,
} from "@checkfu/sdk/AutomationRuns"
import {
	AutomationIncomingTrigger,
	AutomationPlatformTriggers,
	AutomationPollingShape,
} from "@checkfu/sdk/AutomationTriggers"
import { ApiError, apiRequest, checkfu } from "../api.ts"
import { RunHistoryFilter, runHistoryFilterQuery } from "../automation-run-filter.ts"
import { WorkflowOverview, describeWorkflow, workflowGraph } from "../workflow-overview.ts"
import { Automation as AutomationDetails } from "./AutomationData.ts"
import { AutomationChanged, AutomationRunsChanged } from "./AutomationCache.ts"
import { CollectionError, collectionError } from "./Collection.ts"
import { valueOf } from "./query-result.ts"

const Automation = Schema.Struct({
	...AutomationDetails.fields,
	workflow: WorkflowOverview,
	platform_triggers: Schema.optionalKey(AutomationPlatformTriggers),
	triggers: Schema.optionalKey(
		Schema.Struct({ incoming: Schema.Array(AutomationIncomingTrigger) }),
	),
	polling: Schema.optionalKey(AutomationPollingShape),
	last_poll: Schema.optionalKey(
		Schema.Struct({ at: Schema.String, problem: Schema.NullOr(Schema.String) }),
	),
})

const Id = Schema.Struct({ id: Schema.String })
const RunTarget = Schema.Struct({ run: Schema.Finite, scope: Schema.optionalKey(Schema.String) })
const ScopedRun = { ...Id.fields, ...RunTarget.fields }
type RunReadFailure = typeof CollectionError.Type & { readonly retryable: boolean }
const RunHistory = Schema.Struct({
	...Id.fields,
	filter: RunHistoryFilter,
	page: Schema.optionalKey(Schema.String),
})
const FirstTurn = Schema.Struct({
	event_seq: Schema.Int,
	status: AutomationRunFirstTurnStatus,
	stop_reason: Schema.NullOr(
		Schema.Literals([
			"end_turn",
			"interrupted",
			"retries_exhausted",
			"budget_reached",
			"budget_unavailable",
			"refusal",
			"tool_limit",
			"requires_action",
		]),
	),
})
export const RunWait = Schema.Struct({
	node: Schema.String,
	kind: Schema.Literals(["delay", "approval", "signal"]),
	visit: Schema.optionalKey(Schema.Int),
	message: Schema.NullOr(Schema.String),
	absent_references: Schema.optionalKey(Schema.Array(Schema.String)),
	expires_at: Schema.String,
})

const Run = Schema.Struct({
	id: Schema.String,
	automation_id: Schema.String,
	automation_name: Schema.optionalKey(Schema.String),
	automation_revision: Schema.optionalKey(Schema.Finite),
	recovered_from: Schema.optionalKey(
		Schema.Struct({
			run_id: Schema.String,
			run: Schema.Finite,
			node: Schema.String,
			position: Schema.Finite,
			branch: Schema.optionalKey(AutomationRunRecoveryBranch),
		}),
	),
	recoverable_step: Schema.optionalKey(
		Schema.Struct({
			node: Schema.String,
			position: Schema.Finite,
			branch: Schema.optionalKey(AutomationRunRecoveryBranch),
		}),
	),
	run: Schema.Finite,
	status: AutomationRunStatus,
	steps: Schema.optionalKey(Schema.Array(AutomationRunStep)),
	result: Schema.optionalKey(Schema.String),
	wait: Schema.optionalKey(RunWait),
	branch_waits: Schema.optionalKey(
		Schema.Array(Schema.Struct({ ...RunWait.fields, branch_id: Schema.String })),
	),
	trigger: Schema.Union([
		Schema.Struct({ type: Schema.Literals(["manual", "platform", "poll"]) }),
		Schema.Struct({ type: Schema.Literal("schedule"), scheduled_at: Schema.String }),
	]),
	incoming: Schema.optionalKey(AutomationRunIncoming),
	session_id: Schema.NullOr(Schema.String),
	error: Schema.NullOr(Schema.Struct({ type: Schema.String, message: Schema.String })),
	first_turn: Schema.optionalKey(FirstTurn),
	created_at: Schema.String,
})
export const AutomationRunRow = Run
export type AutomationRunRow = typeof Run.Type
export const RunPage = Schema.Struct({
	rows: Schema.Array(Run),
	cursor: Schema.NullOr(Schema.String),
	next: Schema.NullOr(Schema.String),
})

/** A refetch reads every held page again, so the clock stops for a longer list. */
export const whileFirstPage = (
	result: AsyncResult.AsyncResult<ReadonlyArray<typeof RunPage.Type>, unknown>,
) => (valueOf(result)?.length === 1 ? "15 seconds" : undefined)

export class GetAutomation extends Query.Service<GetAutomation>()("dashboard/GetAutomation", {
	args: Id,
	success: Automation,
	tags: [AutomationChanged],
	error: CollectionError,
	staleTime: 0,
	refetchInterval: "15 seconds",
}) {
	static readonly layer = this.toLayer(({ id }) =>
		Effect.tryPromise({
			try: async (signal) => {
				const automation = await checkfu.automations.retrieve(id, signal)
				return { ...automation, workflow: describeWorkflow(workflowGraph(automation)) }
			},
			catch: collectionError,
		}),
	)
}

export class GetAutomationRun extends Query.Service<GetAutomationRun>()(
	"dashboard/GetAutomationRun",
	{
		args: ScopedRun,
		success: Schema.Struct({
			...Run.fields,
			agent: Schema.NullOr(Schema.Struct({ id: Schema.String, version: Schema.Finite })),
			stored_outputs_available: Schema.optionalKey(Schema.Boolean),
			budget: Schema.optionalKey(
				Schema.Struct({
					limit_micro_usd: Schema.Finite,
					spent_micro_usd: Schema.Finite,
					unpriced_requests: Schema.Finite,
					unpriced_micro_usd: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
				}),
			),
		}),
		tags: [AutomationRunsChanged],
		error: CollectionError,
		staleTime: 0,
	},
) {
	static readonly layer = this.toLayer(({ id, run, scope }) => {
		const read = Effect.tryPromise({
			try: async (signal) => {
				const request =
					scope === undefined
						? apiRequest
						: (await import("../automation-write-scope.ts")).scopedAutomationClient(scope)
				const result = await request(automationsRunsRetrieve, {
					path: { automation_id: id, run },
					signal,
				})
				if (scope !== undefined && (result.automation_id !== id || result.run !== run)) {
					throw new Error("The Dashboard could not confirm the requested run.")
				}
				return result
			},
			catch: (error): RunReadFailure => ({
				...collectionError(error),
				retryable: error instanceof ApiError && error.status === 503,
			}),
		})
		const retryUnavailable = (failure: RunReadFailure) =>
			failure.retryable ? Effect.sleep(250).pipe(Effect.andThen(read)) : Effect.fail(failure)
		return read.pipe(Effect.catch(retryUnavailable), Effect.catch(retryUnavailable))
	})
}

export class ListAutomationRuns extends Query.InfiniteService<ListAutomationRuns>()(
	"dashboard/ListAutomationRuns",
	{
		args: RunHistory,
		page: RunPage,
		tags: [AutomationRunsChanged],
		items: (page: typeof RunPage.Type) => page.rows,
		key: ({ run }) => String(run),
		cursor: Schema.String,
		next: ({ next }, pages) =>
			next === null || next.trim() === "" || pages.some(({ cursor }) => cursor === next)
				? Option.none()
				: Option.some(next),
		error: CollectionError,
		staleTime: 0,
		refetchInterval: whileFirstPage,
	},
) {
	static readonly layer = this.toLayer(({ id, filter, page: firstPage }, cursor) =>
		Effect.tryPromise({
			try: async (signal) => {
				const page = Option.getOrUndefined(cursor) ?? firstPage
				const response = await apiRequest(automationsRunsList, {
					path: { automation_id: id },
					query: {
						order: "desc",
						limit: 20,
						...(page === undefined ? {} : { page }),
						...runHistoryFilterQuery(filter),
					},
					signal,
				})
				return { rows: response.data, cursor: page ?? null, next: response.next_page }
			},
			catch: collectionError,
		}),
	)
}

export const automationRunHistoryEntries = (id: string, current?: typeof RunHistory.Type) => [
	...RunHistoryFilter.literals.map((filter) => ListAutomationRuns.entry({ id, filter })),
	...(current?.page === undefined ? [] : [ListAutomationRuns.entry(current)]),
]

export class ReloadAutomation extends Command.Service<ReloadAutomation>()(
	"dashboard/ReloadAutomation",
	{
		args: Id,
		invalidates: ({ id }) => [GetAutomation.entry({ id }), AutomationRunsChanged],
	},
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export class ReloadAutomationRuns extends Command.Service<ReloadAutomationRuns>()(
	"dashboard/ReloadAutomationRuns",
	{
		args: {
			...RunHistory.fields,
			runs: Schema.Array(RunTarget),
		},
		invalidates: ({ runs, ...history }) => [
			...automationRunHistoryEntries(history.id, history),
			...runs.map((run) => GetAutomationRun.entry({ id: history.id, ...run })),
		],
	},
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export class ReloadRequestedRun extends Command.Service<ReloadRequestedRun>()(
	"dashboard/ReloadRequestedRun",
	{
		args: ScopedRun,
		invalidates: (args) => [GetAutomationRun.entry(args)],
	},
) {
	static readonly layer = this.toLayer(() => Effect.void)
}
