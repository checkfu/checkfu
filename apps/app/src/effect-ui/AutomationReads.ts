import { Command, Query } from "@effect/ui"
import { Effect, Option, Schema } from "effect"
import { apiRequest, checkfu } from "../api.ts"
import { Automation } from "./AutomationData.ts"
import { AutomationChanged } from "./AutomationCache.ts"
import { CollectionError, collectionError } from "./Collection.ts"

const Id = Schema.Struct({ id: Schema.String })
export const RunHistoryFilter = Schema.Literals(["all", "started", "failed"])
const RunHistory = Schema.Struct({ ...Id.fields, filter: RunHistoryFilter })
const Run = Schema.Struct({
	run: Schema.Finite,
	status: Schema.Literals(["started", "failed"]),
	trigger: Schema.Union([
		Schema.Struct({ type: Schema.Literal("manual") }),
		Schema.Struct({ type: Schema.Literal("schedule"), scheduled_at: Schema.String }),
	]),
	session_id: Schema.NullOr(Schema.String),
	error: Schema.NullOr(Schema.Struct({ type: Schema.String, message: Schema.String })),
	created_at: Schema.String,
})
const RunPage = Schema.Struct({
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
			try: (signal) => checkfu.automations.retrieve(id, signal),
			catch: collectionError,
		}),
	)
}

export class GetAutomationRun extends Query.Service<GetAutomationRun>()(
	"dashboard/GetAutomationRun",
	{
		args: { ...Id.fields, run: Schema.Finite },
		success: Schema.Struct({
			...Run.fields,
			agent: Schema.Struct({ id: Schema.String, version: Schema.Finite }),
		}),
		error: CollectionError,
		staleTime: 0,
	},
) {
	static readonly layer = this.toLayer(({ id, run }) =>
		Effect.tryPromise({
			try: (signal) =>
				apiRequest("automations.runs.retrieve", { path: { automation_id: id, run }, signal }),
			catch: collectionError,
		}),
	)
}

export class ListAutomationRuns extends Query.InfiniteService<ListAutomationRuns>()(
	"dashboard/ListAutomationRuns",
	{
		args: RunHistory,
		page: RunPage,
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
				const paging = { limit: 20, ...(page === undefined ? {} : { page }) }
				const response = await (filter === "all"
					? apiRequest("automations.runs.list", {
							path: { automation_id: id },
							query: { ...paging, order: "desc" },
							signal,
						})
					: apiRequest("automationRuns.list", {
							query: { ...paging, automation_id: id, has_error: filter === "failed" },
							signal,
						}))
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
		invalidates: ({ id }) => [GetAutomation.entry({ id }), ...automationRunHistoryEntries(id)],
	},
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export class ReloadAutomationRuns extends Command.Service<ReloadAutomationRuns>()(
	"dashboard/ReloadAutomationRuns",
	{
		args: { ...Id.fields, run: Schema.optionalKey(Schema.Finite) },
		invalidates: ({ id, run }) => [
			...automationRunHistoryEntries(id),
			...(run === undefined ? [] : [GetAutomationRun.entry({ id, run })]),
		],
	},
) {
	static readonly layer = this.toLayer(() => Effect.void)
}
