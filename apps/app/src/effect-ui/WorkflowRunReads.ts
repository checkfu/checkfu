import { automationRunOutcome } from "@checkfu/sdk/AutomationRuns"
import { automationRunsList } from "@checkfu/sdk/fetch"
import { Command, Query } from "effect/ui"
import { Effect, Option, Schema } from "effect"
import { apiRequest } from "../api.ts"
import { AutomationRunsChanged } from "./AutomationCache.ts"
import { RunPage, whileFirstPage } from "./AutomationReads.ts"
import { CollectionError, collectionError } from "./Collection.ts"
import { WorkspaceRunHistorySearch } from "./routes.ts"

export class ListWorkspaceWorkflowRuns extends Query.InfiniteService<ListWorkspaceWorkflowRuns>()(
	"dashboard/ListWorkspaceWorkflowRuns",
	{
		args: Schema.Struct({
			...WorkspaceRunHistorySearch.fields,
			wait_kind: Schema.optionalKey(Schema.Literal("approval")),
		}),
		page: RunPage,
		tags: [AutomationRunsChanged],
		items: (page: typeof RunPage.Type) => page.rows,
		key: ({ id }) => id,
		cursor: Schema.String,
		next: ({ next }, pages) =>
			next === null || next.trim() === "" || pages.some(({ cursor }) => cursor === next)
				? Option.none()
				: Option.some(next),
		error: CollectionError,
		staleTime: 0,
		// Approve and Decline act at once, so rows must not move under the pointer.
		refetchInterval: (result, { wait_kind }) =>
			wait_kind === "approval" ? undefined : whileFirstPage(result),
	},
) {
	static readonly layer = this.toLayer(({ status, ...filters }, cursor) =>
		Effect.tryPromise({
			try: async (signal) => {
				const page = Option.getOrUndefined(cursor)
				const response = await apiRequest(automationRunsList, {
					query: {
						...filters,
						...(status === undefined ? {} : { outcome: automationRunOutcome({ status }) }),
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

export class RefreshWorkspaceWorkflowRuns extends Command.Service<RefreshWorkspaceWorkflowRuns>()(
	"dashboard/RefreshWorkspaceWorkflowRuns",
	{
		args: Schema.Struct({}),
		invalidates: () => [AutomationRunsChanged],
	},
) {
	static readonly layer = this.toLayer(() => Effect.void)
}
