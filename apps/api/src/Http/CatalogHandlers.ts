import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import * as Base64Url from "effect/encoding/Base64Url"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import { CheckfuApi } from "./Api.ts"
import { handled, reject } from "./HttpHelpers.ts"
import { listPage } from "./Listing.ts"

const utf8 = new TextEncoder()

const decodeCursor = Schema.decodeUnknownResult(
	Schema.fromJsonString(Schema.Struct({ search: Schema.String, after: Schema.String })),
)

const decodeSettings = Schema.decodeUnknownOption(
	Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
)

const loadCatalog = Effect.promise(() => import("../Connection/Catalog.ts"))

export const CatalogLive = HttpApiBuilder.group(CheckfuApi, "catalog_entries", (handlers) =>
	handlers
		.handle("list", ({ query }) =>
			Effect.gen(function* () {
				const { listCatalog } = yield* loadCatalog
				const filter = { query: query.query ?? "", kind: query.kind, tier: query.tier }
				const key = JSON.stringify([
					filter.query.trim().toLowerCase(),
					filter.kind ?? null,
					filter.tier ?? null,
				])
				const fingerprint = Base64Url.encode(
					new Uint8Array(
						yield* Effect.promise(() => crypto.subtle.digest("SHA-256", utf8.encode(key))),
					),
				)
				const matches = listCatalog(filter)
				let start = 0
				if (query.page !== undefined) {
					const text = Base64Url.decodeString(query.page)
					const cursor = Result.isSuccess(text) ? decodeCursor(text.success) : undefined
					const after =
						cursor === undefined ||
						Result.isFailure(cursor) ||
						cursor.success.search !== fingerprint
							? -1
							: matches.findIndex(({ id }) => id === cursor.success.after)
					if (after === -1) {
						return yield* reject(400, "Invalid page token for the catalog search.")
					}
					start = after + 1
				}
				const limit = query.limit ?? 50
				const data = matches.slice(start, start + limit)
				const last = data.at(-1)
				return listPage(
					data,
					start + limit < matches.length && last !== undefined
						? Base64Url.encode(JSON.stringify({ search: fingerprint, after: last.id }))
						: null,
				)
			}).pipe(handled),
		)
		.handle("get", ({ params }) =>
			Effect.gen(function* () {
				const { catalogChannelRequirements, catalogEntry } = yield* loadCatalog
				const entry =
					catalogEntry(params.catalog_entry_id) ??
					(yield* reject(404, `Catalog entry ${params.catalog_entry_id} not found.`, {
						resource_id: params.catalog_entry_id,
					}))
				const channel = entry.kinds.includes("channel")
					? yield* Effect.promise(() => catalogChannelRequirements(entry.id))
					: undefined
				return channel === undefined ? entry : { ...entry, channel }
			}).pipe(handled),
		)
		.handle("getOpenApiDocument", ({ params, query }) =>
			Effect.gen(function* () {
				const settings = decodeSettings(query.settings ?? "{}")
				if (Option.isNone(settings)) {
					return yield* reject(400, "settings must be a JSON object of text values by setting ID.")
				}
				const { catalogOpenApiToolset } = yield* loadCatalog
				const toolset = catalogOpenApiToolset(params.catalog_entry_id, query.action, settings.value)
				return "refused" in toolset ? yield* reject(toolset.refused, toolset.message) : toolset
			}).pipe(handled),
		),
)
