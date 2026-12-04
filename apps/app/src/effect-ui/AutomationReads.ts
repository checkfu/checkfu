import { Command, Query } from "@effect/ui"
import { Effect, Option, Schema } from "effect"
import {
	AutomationRunStatus,
	AutomationRunStep,
	DEFAULT_AUTOMATION_GRAPH,
} from "@checkfu/sdk/AutomationRuns"
import {
	AutomationIncomingTrigger,
	AutomationPlatformTriggers,
	AutomationPollingShape,
} from "@checkfu/sdk/AutomationTriggers"
import { ApiError, apiRequest, checkfu } from "../api.ts"
import { RunHistoryFilter } from "../automation-run-filter.ts"
import { WorkflowOverview, describeWorkflow } from "../workflow-overview.ts"
import { Automation as AutomationDetails } from "./AutomationData.ts"
import { AutomationChanged, AutomationRunsChanged } from "./AutomationCache.ts"
import { CollectionError, collectionError } from "./Collection.ts"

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
const RunScope = Schema.optionalKey(Schema.String)
type RunReadFailure = { readonly error: typeof CollectionError.Type; readonly retryable: boolean }
const RunHistory = Schema.Struct({ ...Id.fields, filter: RunHistoryFilter })
const FirstTurn = Schema.Struct({
	event_seq: Schema.Int,
	status: Schema.Literals([
		"running",
		"requires_action",
		"completed",
		"failed",
		"interrupted",
		"terminated",
	]),
	stop_reason: Schema.NullOr(
		Schema.Literals([
			"end_turn",
			"interrupted",
			"retries_exhausted",
			"budget_reached",
			"budget_unavailable",
			"refusal",
			"requires_action",
		]),
	),
})
const Run = Schema.Struct({
	id: Schema.String,
	automation_id: Schema.String,
	run: Schema.Finite,
	status: AutomationRunStatus,
	steps: Schema.optionalKey(Schema.Array(AutomationRunStep)),
	result: Schema.optionalKey(Schema.String),
	wait: Schema.optionalKey(
		Schema.Struct({
			node: Schema.String,
			kind: Schema.Literals(["delay", "approval", "signal"]),
			visit: Schema.optionalKey(Schema.Int),
			message: Schema.NullOr(Schema.String),
			expires_at: Schema.String,
		}),
	),
	trigger: Schema.Union([
		Schema.Struct({ type: Schema.Literal("manual") }),
		Schema.Struct({ type: Schema.Literal("platform") }),
		Schema.Struct({ type: Schema.Literal("poll") }),
		Schema.Struct({ type: Schema.Literal("schedule"), scheduled_at: Schema.String }),
	]),
	session_id: Schema.NullOr(Schema.String),
	error: Schema.NullOr(Schema.Struct({ type: Schema.String, message: Schema.String })),
	first_turn: Schema.optionalKey(FirstTurn),
	created_at: Schema.String,
})
export type AutomationRunRow = typeof Run.Type
export const RunPage = Schema.Struct({
	rows: Schema.Array(Run),
	cursor: Schema.NullOr(Schema.String),
	next: Schema.NullOr(Schema.String),
})

export class GetAutomation extends Query.Service<GetAutomation>()("dashboard/GetAutomation", {
	args: Id,
	success: Automation,
	tags: [AutomationChanged],
	error: CollectionError,
	staleTime: 0,
}) {
	static readonly layer = this.toLayer(({ id }) =>
		Effect.tryPromise({
			try: async (signal) => {
				const automation = await checkfu.automations.retrieve(id, signal)
				const start = automation.start ?? DEFAULT_AUTOMATION_GRAPH.start
				const nodes = automation.nodes ?? DEFAULT_AUTOMATION_GRAPH.nodes
				return { ...automation, workflow: describeWorkflow({ start, nodes }) }
			},
			catch: collectionError,
		}),
	)
}

export class GetAutomationRun extends Query.Service<GetAutomationRun>()(
	"dashboard/GetAutomationRun",
	{
		args: { ...Id.fields, run: Schema.Finite, scope: RunScope },
		success: Schema.Struct({
			...Run.fields,
			agent: Schema.Struct({ id: Schema.String, version: Schema.Finite }),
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
				const result = await request("automations.runs.retrieve", {
					path: { automation_id: id, run },
					signal,
				})
				if (scope !== undefined && (result.automation_id !== id || result.run !== run)) {
					throw new Error("The Dashboard could not confirm the requested run.")
				}
				return result
			},
			catch: (error): RunReadFailure => ({
				error: collectionError(error),
				retryable: error instanceof ApiError && error.status === 503,
			}),
		})
		const retryUnavailable = (failure: RunReadFailure) =>
			failure.retryable
				? Effect.sleep("250 millis").pipe(Effect.andThen(read))
				: Effect.fail(failure)
		return read.pipe(
			Effect.catch(retryUnavailable),
			Effect.catch(retryUnavailable),
			Effect.mapError(({ error }) => error),
		)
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
	},
) {
	static readonly layer = this.toLayer(({ id, filter }, cursor) =>
		Effect.tryPromise({
			try: async (signal) => {
				const page = Option.getOrUndefined(cursor)
				const response = await apiRequest("automations.runs.list", {
					path: { automation_id: id },
					query: {
						order: "desc",
						limit: 20,
						...(page === undefined ? {} : { page }),
						...(filter === "all" ? {} : { status: filter }),
					},
					signal,
				})
				return { rows: response.data, cursor: page ?? null, next: response.next_page }
			},
			catch: collectionError,
		}),
	)
}

export const automationRunHistoryEntries = (id: string) =>
	RunHistoryFilter.literals.map((filter) => ListAutomationRuns.entry({ id, filter }))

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
			...Id.fields,
			runs: Schema.Array(Schema.Struct({ run: Schema.Finite, scope: RunScope })),
		},
		invalidates: ({ id, runs }) => [
			...automationRunHistoryEntries(id),
			...runs.map((run) => GetAutomationRun.entry({ id, ...run })),
		],
	},
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export class ReloadRequestedRun extends Command.Service<ReloadRequestedRun>()(
	"dashboard/ReloadRequestedRun",
	{
		args: { ...Id.fields, run: Schema.Finite, scope: RunScope },
		invalidates: (args) => [GetAutomationRun.entry(args)],
	},
) {
	static readonly layer = this.toLayer(() => Effect.void)
}
