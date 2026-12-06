import * as Domain from "@alchemy.run/domain"
import * as Layer from "effect/Layer"
import { ApiKey } from "./ApiKeys/ApiKey.aggregate.ts"
import { ApiKeyListing, ApiKeyListingLive } from "./ApiKeys/ApiKeyListing.projection.ts"
import { ListApiKeys, ListApiKeysLive } from "./ApiKeys/ListApiKeys.query.ts"

export class ApiKeys extends Domain.Model("ApiKeys", {
	aggregates: [ApiKey],
	projections: [ApiKeyListing],
	queries: [ListApiKeys],
	sometimes: {
		AnApiKeyIsCreated: (m) => m.ApiKey.some((k) => k.state.status === "active"),
		AnApiKeyIsArchived: (m) => m.ApiKey.some((k) => k.state.status === "archived"),
	},
}) {}

export class ApiKeysDomainApi extends Domain.Api("ApiKeysDomainApi", {
	model: ApiKeys,
	commands: ["CreateApiKey", "ArchiveApiKey"],
	queries: ["ListApiKeys"],
}) {}

export const ApiKeysHandlersLive = Layer.mergeAll(ApiKeyListingLive, ListApiKeysLive)
