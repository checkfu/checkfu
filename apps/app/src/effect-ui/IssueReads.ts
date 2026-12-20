import { issuesList } from "@checkfu/sdk/fetch"
import { Command, Query } from "effect/ui"
import { Effect, Option, Schema } from "effect"
import { apiRequest } from "../api.ts"
import { CollectionError, collectionError } from "./Collection.ts"
import { IssueSearch } from "./routes.ts"

/** Asked again whenever an issue changes or the page is refreshed. */
export const IssuesChanged = Query.Tag("dashboard/IssuesChanged")

export const IssueRow = Schema.Struct({
	id: Schema.String,
	agent_id: Schema.String,
	agent_version: Schema.Finite,
	error_type: Schema.String,
	title: Schema.String,
	status: Schema.Literals(["open", "resolved", "ignored"]),
	resolution_note: Schema.NullOr(Schema.String),
	occurrences: Schema.Finite,
	first_seen_at: Schema.String,
	last_seen_at: Schema.String,
	example_runs: Schema.Array(
		Schema.Struct({ run_id: Schema.String, session_id: Schema.String, finished_at: Schema.String }),
	),
})
export type IssueRow = typeof IssueRow.Type

const IssuePage = Schema.Struct({
	rows: Schema.Array(IssueRow),
	cursor: Schema.NullOr(Schema.String),
	next: Schema.NullOr(Schema.String),
})

const positiveVersion = (value: string | undefined): number | undefined => {
	const version = value === undefined ? Number.NaN : Number(value)
	return Number.isSafeInteger(version) && version > 0 ? version : undefined
}

export class ListIssues extends Query.InfiniteService<ListIssues>()("dashboard/ListIssues", {
	args: IssueSearch,
	page: IssuePage,
	tags: [IssuesChanged],
	items: (page: typeof IssuePage.Type) => page.rows,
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
		Effect.tryPromise({
			try: async (signal) => {
				const page = Option.getOrUndefined(cursor)
				const version = positiveVersion(filters.agent_version)
				const response = await apiRequest(issuesList, {
					query: {
						...(filters.status === undefined ? {} : { status: filters.status }),
						...(filters.agent_id === undefined ? {} : { agent_id: filters.agent_id }),
						...(version === undefined ? {} : { agent_version: version }),
						...(page === undefined ? {} : { page }),
					},
					signal,
				})
				return { rows: response.data, cursor: page ?? null, next: response.next_page }
			},
			catch: collectionError,
		}),
	)
}

export class RefreshIssues extends Command.Service<RefreshIssues>()("dashboard/RefreshIssues", {
	args: Schema.Struct({}),
	invalidates: () => [IssuesChanged],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}
