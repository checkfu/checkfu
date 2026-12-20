import { agentsList } from "@checkfu/sdk/fetch"
import { Query } from "effect/ui"
import { Effect, Schema } from "effect"
import { apiRequest, errorMessage, withSignal } from "../api.ts"
import { CatalogChanged } from "./Collection.ts"

export class AgentNames extends Query.Service<AgentNames>()("dashboard/AgentNames", {
	args: Schema.Struct({ ids: Schema.Array(Schema.String) }),
	success: Schema.Record(Schema.String, Schema.String),
	error: Schema.String,
	tags: [CatalogChanged],
	staleTime: 0,
}) {
	static readonly layer = this.toLayer(({ ids }) =>
		Effect.tryPromise({
			try: async (signal) => {
				const remaining = new Set(ids)
				const names = new Map<string, string>()
				const seen = new Set<string>()
				let page: string | undefined
				while (remaining.size > 0) {
					const result = await apiRequest(agentsList, {
						query: { include_archived: true, limit: 100, ...(page === undefined ? {} : { page }) },
						...withSignal(signal),
					})
					for (const { id, name } of result.data) {
						if (remaining.delete(id)) {
							names.set(id, name)
						}
					}
					if (!result.next_page || seen.has(result.next_page)) {
						break
					}
					page = result.next_page
					seen.add(page)
				}
				return Object.fromEntries(names)
			},
			catch: errorMessage,
		}),
	)
}
