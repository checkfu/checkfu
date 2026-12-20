import { automationsList } from "@checkfu/sdk/fetch"
import { CustomWebhookVerificationKind, InboundBindingType } from "@checkfu/sdk/InboundSources"
import { Command, Query } from "effect/ui"
import { Effect, Option, Schema } from "effect"
import { apiRequest, checkfu } from "../api.ts"
import { deploymentApiUrl } from "../deployment-api-url.ts"
import { pageBindings, verificationOf } from "../inbound-endpoints.ts"
import { CollectionError, CatalogChanged, collectionError } from "./Collection.ts"

export const InboundSource = InboundBindingType
export const InboundSubscriptionStatus = Schema.Literals(["registering", "registered", "uncertain"])
export const InboundEndpoint = Schema.Struct({
	id: Schema.String,
	type: InboundSource,
	catalog_source: Schema.optionalKey(Schema.String),
	verification_kind: Schema.optionalKey(CustomWebhookVerificationKind),
	path: Schema.String,
	automation_id: Schema.String,
})
const Summary = Schema.Struct({
	...InboundEndpoint.fields,
	automation_status: Schema.optionalKey(Schema.Literals(["active", "paused", "archived"])),
	event: Schema.optional(Schema.String),
	source_account: Schema.optional(Schema.String),
	needs_signing_secret: Schema.optional(Schema.Boolean),
	subscription: Schema.optionalKey(InboundSubscriptionStatus),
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
				const { data, next_page } = await pageBindings(page, signal)
				return {
					data: data.map((binding) => {
						const kind = verificationOf(binding)
						return kind === undefined ? binding : { ...binding, verification_kind: kind }
					}),
					cursor: page,
					next: next_page,
				}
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

const missingAutomation = (error: typeof CollectionError.Type): boolean => error.unavailable
const AutomationChoicePage = Schema.Struct({
	data: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
	cursor: Schema.NullOr(Schema.String),
	next: Schema.NullOr(Schema.String),
})
const AutomationSelection = { selected: Schema.optionalKey(Schema.String) }

export class EndpointAutomationChoices extends Query.InfiniteService<EndpointAutomationChoices>()(
	"dashboard/EndpointAutomationChoices",
	{
		args: AutomationSelection,
		page: AutomationChoicePage,
		items: (page: typeof AutomationChoicePage.Type) => page.data,
		key: ({ id }) => id,
		cursor: Schema.String,
		next: ({ next }, pages) =>
			next === null || next.trim() === "" || pages.some(({ cursor }) => cursor === next)
				? Option.none()
				: Option.some(next),
		error: CollectionError,
		tags: [CatalogChanged],
		staleTime: 0,
	},
) {
	static readonly layer = this.toLayer(({ selected }, cursor) =>
		Effect.gen(function* () {
			const page = Option.getOrNull(cursor)
			const { data, next_page } = yield* Effect.tryPromise({
				try: (signal) =>
					apiRequest(automationsList, {
						query: { limit: 100, order: "desc", ...(page === null ? {} : { page }) },
						signal,
					}),
				catch: collectionError,
			})
			const choices = data
				.filter(({ status, archived_at }) => status === "active" && archived_at === null)
				.map(({ id, name }) => ({ id, name }))
			const result = { data: choices, cursor: page, next: next_page }
			if (page !== null || selected === undefined || choices.some(({ id }) => id === selected)) {
				return result
			}
			const retrieve = Effect.tryPromise({
				try: (signal) => checkfu.automations.retrieve(selected, signal),
				catch: collectionError,
			}).pipe(Effect.catchIf(missingAutomation, () => Effect.undefined))
			for (const delay of [0, 200, 400, 800, 1600]) {
				if (delay > 0) {
					yield* Effect.sleep(delay)
				}
				const saved = yield* retrieve
				if (saved !== undefined) {
					return saved.status === "active" && saved.archived_at === null
						? { ...result, data: [{ id: saved.id, name: saved.name }, ...choices] }
						: result
				}
			}
			return result
		}),
	)
}

export class ReloadEndpointAutomationChoices extends Command.Service<ReloadEndpointAutomationChoices>()(
	"dashboard/ReloadEndpointAutomationChoices",
	{
		args: AutomationSelection,
		invalidates: (args) => [EndpointAutomationChoices.entry(args)],
	},
) {
	static readonly layer = this.toLayer(() => Effect.void)
}
