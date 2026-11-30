import { Command, Query } from "@effect/ui"
import { Effect, Option, Schema } from "effect"
import { ApiError, apiRequest, checkfu, deploymentApiUrl } from "../api.ts"
import { pageBindings } from "../inbound-endpoints.ts"
import { CollectionError, CatalogChanged, collectionError } from "./Collection.ts"

export const InboundSource = Schema.Literals(["webhook", "discord", "github", "linear", "notion"])
export const InboundEndpoint = Schema.Struct({
	id: Schema.String,
	type: InboundSource,
	path: Schema.String,
	deployment_id: Schema.String,
})
const Summary = Schema.Struct({
	...InboundEndpoint.fields,
	event: Schema.optional(Schema.String),
	source_account: Schema.optional(Schema.String),
	needs_signing_secret: Schema.optional(Schema.Boolean),
})
const IncomingPage = Schema.Struct({
	data: Schema.Array(Summary),
	cursor: Schema.NullOr(Schema.String),
	next: Schema.NullOr(Schema.String),
})

export class ListIncomingEndpoints extends Query.InfiniteService<ListIncomingEndpoints>()(
	"dashboard/ListIncomingEndpoints",
	{
		page: IncomingPage,
		items: (page: typeof IncomingPage.Type) => page.data,
		key: ({ id }) => id,
		cursor: Schema.String,
		next: ({ next }, pages) =>
			next === null || next.trim() === "" || pages.some(({ cursor }) => cursor === next)
				? Option.none()
				: Option.some(next),
		error: CollectionError,
		staleTime: 0,
	},
) {
	static readonly layer = this.toLayer((_, cursor) =>
		Effect.tryPromise({
			try: async (signal) => {
				const page = Option.getOrElse(cursor, () => null)
				const { data, next_cursor } = await pageBindings(page, signal)
				return { data, cursor: page, next: next_cursor }
			},
			catch: collectionError,
		}),
	)
}

export class ReloadIncomingEndpoints extends Command.Service<ReloadIncomingEndpoints>()(
	"dashboard/ReloadIncomingEndpoints",
	{
		invalidates: () => [ListIncomingEndpoints.entry({})],
	},
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export class ReadEndpointUrl extends Query.Service<ReadEndpointUrl>()("dashboard/ReadEndpointUrl", {
	success: Schema.String,
	error: CollectionError,
	staleTime: "Infinity",
}) {
	static readonly layer = this.toLayer(() =>
		Effect.tryPromise({ try: deploymentApiUrl, catch: collectionError }),
	)
}

export class EndpointAutomationChoices extends Query.Service<EndpointAutomationChoices>()(
	"dashboard/EndpointAutomationChoices",
	{
		args: { selected: Schema.optionalKey(Schema.String) },
		success: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
		error: CollectionError,
		tags: [CatalogChanged],
		staleTime: 0,
	},
) {
	static readonly layer = this.toLayer(({ selected }) =>
		Effect.tryPromise({
			try: async (signal) => {
				const { data } = await apiRequest("deployments.list", {
					query: { limit: 100, order: "desc" },
					signal,
				})
				const choices = data
					.filter(({ status, archived_at }) => status === "active" && archived_at === null)
					.map(({ id, name }) => ({ id, name }))
				if (selected !== undefined && !choices.some(({ id }) => id === selected)) {
					try {
						const saved = await checkfu.deployments.retrieve(selected, signal)
						if (saved.status === "active" && saved.archived_at === null) {
							return [{ id: saved.id, name: saved.name }, ...choices]
						}
					} catch (error) {
						if (!(error instanceof ApiError) || error.status !== 404) {
							throw error
						}
					}
				}
				return choices
			},
			catch: collectionError,
		}),
	)
}
