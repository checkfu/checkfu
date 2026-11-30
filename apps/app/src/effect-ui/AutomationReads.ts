import { Command, Query } from "@effect/ui"
import { Effect, Option, Schema } from "effect"
import { checkfu, retrieveAutomationDetail } from "../api.ts"
import { Automation } from "./AutomationData.ts"
import { AutomationChanged } from "./AutomationCache.ts"
import { CollectionError, collectionError } from "./Collection.ts"

const Id = Schema.Struct({ id: Schema.String })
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

const DeploymentDetail = Schema.Struct({
	type: Schema.Literal("deployment"),
	id: Schema.String,
	name: Schema.String,
	description: Schema.NullOr(Schema.String),
	schedule: Schema.NullOr(Schema.Struct({ timezone: Schema.String })),
	status: Schema.Literals(["active", "paused"]),
	archived_at: Schema.NullOr(Schema.String),
})

export class GetAutomation extends Query.Service<GetAutomation>()("dashboard/GetAutomation", {
	args: Id,
	success: Schema.Union([Automation, DeploymentDetail]),
	tags: [AutomationChanged],
	error: CollectionError,
	staleTime: 0,
}) {
	static readonly layer = this.toLayer(({ id }) =>
		Effect.tryPromise({
			try: (signal) => retrieveAutomationDetail(id, signal),
			catch: collectionError,
		}),
	)
}

export class ListAutomationRuns extends Query.InfiniteService<ListAutomationRuns>()(
	"dashboard/ListAutomationRuns",
	{
		args: Id,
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
	static readonly layer = this.toLayer(({ id }, cursor) =>
		Effect.tryPromise({
			try: async (signal) => {
				const page = Option.getOrUndefined(cursor)
				const response = await checkfu.automations.runs(id, page, signal)
				return { rows: response.data, cursor: page ?? null, next: response.next_page }
			},
			catch: collectionError,
		}),
	)
}

export class ReloadAutomation extends Command.Service<ReloadAutomation>()(
	"dashboard/ReloadAutomation",
	{
		args: Id,
		invalidates: ({ id }) => [GetAutomation.entry({ id }), ListAutomationRuns.entry({ id })],
	},
) {
	static readonly layer = this.toLayer(() => Effect.void)
}
