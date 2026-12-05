import { Query } from "@effect/ui"
import { Effect, Option, Schema } from "effect"
import { apiRequest } from "../api.ts"
import { AutomationRunsChanged } from "./AutomationCache.ts"
import { RunPage } from "./AutomationReads.ts"
import { CollectionError, collectionError } from "./Collection.ts"

export class ListWorkflowApprovals extends Query.InfiniteService<ListWorkflowApprovals>()(
	"dashboard/ListWorkflowApprovals",
	{
		args: Schema.Struct({}),
		page: RunPage,
		tags: [AutomationRunsChanged],
		items: (page: typeof RunPage.Type) => page.rows,
		key: ({ id }) => id,
		cursor: Schema.String,
		next: ({ next }, pages) =>
			next === null || pages.some(({ cursor }) => cursor === next)
				? Option.none()
				: Option.some(next),
		error: CollectionError,
		staleTime: 0,
	},
) {
	static readonly layer = this.toLayer((_, cursor) =>
		Effect.tryPromise({
			try: async (signal) => {
				const page = Option.getOrUndefined(cursor)
				const response = await apiRequest("automationRuns.list", {
					query: { page, wait_kind: "approval" },
					signal,
				})
				return { rows: response.data, cursor: page ?? null, next: response.next_page }
			},
			catch: collectionError,
		}),
	)
}
