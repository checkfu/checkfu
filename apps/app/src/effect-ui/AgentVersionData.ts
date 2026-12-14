import { agentsVersionsList } from "@checkfu/sdk/fetch"
import { Command, Query } from "effect/ui"
import { Effect, Option, Schema } from "effect"
import { apiRequest } from "../api.ts"
import { CatalogChanged, CollectionError, collectionError } from "./Collection.ts"

export const AgentId = Schema.Struct({ id: Schema.String })
const Page = Schema.Struct({
	rows: Schema.Array(Schema.Struct({ version: Schema.Finite, updated_at: Schema.String })),
	cursor: Schema.NullOr(Schema.String),
	next: Schema.NullOr(Schema.String),
})
export class ListVersions extends Query.InfiniteService<ListVersions>()(
	"dashboard/ListAgentVersions",
	{
		args: AgentId,
		page: Page,
		items: (page: typeof Page.Type) => page.rows,
		key: ({ version }) => String(version),
		cursor: Schema.String,
		next: ({ next }, pages) =>
			next === null || pages.some(({ cursor }) => cursor === next)
				? Option.none()
				: Option.some(next),
		error: CollectionError,
		tags: [CatalogChanged],
		staleTime: 0,
	},
) {
	static readonly layer = this.toLayer(({ id }, cursor) =>
		Effect.tryPromise({
			try: async (signal) => {
				const result = await apiRequest(agentsVersionsList, {
					path: { agent_id: id },
					query: { page: Option.getOrUndefined(cursor), limit: 10 },
					signal,
				})
				return { rows: result.data, cursor: Option.getOrNull(cursor), next: result.next_page }
			},
			catch: collectionError,
		}),
	)
}

export class RefreshVersions extends Command.Service<RefreshVersions>()(
	"dashboard/RefreshAgentVersions",
	{
		args: AgentId,
		invalidates: (args) => [ListVersions.entry(args)],
	},
) {
	static readonly layer = this.toLayer(() => Effect.void)
}
