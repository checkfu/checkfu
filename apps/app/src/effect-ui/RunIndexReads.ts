import { runsList } from "@checkfu/sdk/fetch"
import { Command, Query } from "effect/ui"
import { DateTime, Effect, Option, Schema } from "effect"
import { apiRequest } from "../api.ts"
import { CollectionError, collectionError } from "./Collection.ts"
import { RunIndexSearch } from "./routes.ts"

const RunIndexChanged = Query.Tag("dashboard/RunIndexChanged")

const nullableNumber = Schema.NullOr(Schema.Finite)

export const RunIndexRow = Schema.Struct({
	id: Schema.String,
	session_id: Schema.String,
	agent_id: Schema.String,
	agent_version: Schema.Finite,
	turn: Schema.Finite,
	status: Schema.String,
	stop_reason: Schema.NullOr(Schema.String),
	error_type: Schema.NullOr(Schema.String),
	cost_micro_usd: Schema.Finite,
	unpriced_requests: Schema.Finite.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))),
	input_tokens: Schema.Finite,
	output_tokens: Schema.Finite,
	tool_calls: Schema.Finite,
	started_at: Schema.NullOr(Schema.String),
	finished_at: Schema.String,
	first_token_ms: nullableNumber,
})
export type RunIndexRow = typeof RunIndexRow.Type

const RunIndexPage = Schema.Struct({
	rows: Schema.Array(RunIndexRow),
	cursor: Schema.NullOr(Schema.String),
	next: Schema.NullOr(Schema.String),
})

export const RunFailureGroup = Schema.Struct({
	key: Schema.NullOr(Schema.String),
	runs: Schema.Finite,
	cost_micro_usd: Schema.Finite,
	unpriced_requests: Schema.Finite.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))),
	p90_duration_ms: nullableNumber,
})
export type RunFailureGroup = typeof RunFailureGroup.Type

export const agentQuery = ({ agent_id, agent_version }: typeof RunIndexSearch.Type) => {
	if (!agent_id?.trim()) {
		return {}
	}
	const version = Number(agent_version)
	return Number.isSafeInteger(version) && version > 0 && String(version) === agent_version
		? { agent_id, agent_version: version }
		: { agent_id }
}

const filterQuery = (filters: typeof RunIndexSearch.Type) => ({
	...(filters.status === undefined ? {} : { status: filters.status }),
	...agentQuery(filters),
	...(filters.error_type === undefined ? {} : { error_type: filters.error_type }),
})

const windowStart = Effect.map(DateTime.now, (now) =>
	DateTime.formatIso(DateTime.subtract(now, { days: 30 })),
)

export class ListRunIndex extends Query.InfiniteService<ListRunIndex>()("dashboard/ListRunIndex", {
	args: RunIndexSearch,
	page: RunIndexPage,
	tags: [RunIndexChanged],
	items: (page: typeof RunIndexPage.Type) => page.rows,
	key: ({ id }) => id,
	cursor: Schema.String,
	next: ({ next }, pages) =>
		next === null || pages.some(({ cursor }) => cursor === next)
			? Option.none()
			: Option.some(next),
	error: CollectionError,
	staleTime: 0,
}) {
	static readonly layer = this.toLayer((filters, cursor) =>
		Effect.flatMap(windowStart, (from) =>
			Effect.tryPromise({
				try: async (signal) => {
					const page = Option.getOrUndefined(cursor)
					const response = await apiRequest(runsList, {
						query: {
							...filterQuery(filters),
							...(filters.within === undefined ? {} : { from }),
							...(page === undefined ? {} : { page }),
						},
						signal,
					})
					return { rows: response.data, cursor: page ?? null, next: response.next_page }
				},
				catch: collectionError,
			}),
		),
	)
}

/** The last 30 days' failed runs that pass the agent filter, counted per error type. */
export class ListRunFailures extends Query.Service<ListRunFailures>()("dashboard/ListRunFailures", {
	args: RunIndexSearch,
	success: Schema.Array(RunFailureGroup),
	error: CollectionError,
	staleTime: 0,
	tags: [RunIndexChanged],
}) {
	static readonly layer = this.toLayer((filters) =>
		Effect.flatMap(windowStart, (from) =>
			Effect.tryPromise({
				try: async (signal) => {
					const response = await apiRequest(runsList, {
						query: {
							...agentQuery(filters),
							from,
							status: "failed",
							group_by: "error_type",
							limit: 1,
						},
						signal,
					})
					return response.groups ?? []
				},
				catch: collectionError,
			}),
		),
	)
}

export class RefreshRunIndex extends Command.Service<RefreshRunIndex>()(
	"dashboard/RefreshRunIndex",
	{ args: Schema.Struct({}), invalidates: () => [RunIndexChanged] },
) {
	static readonly layer = this.toLayer(() => Effect.void)
}
