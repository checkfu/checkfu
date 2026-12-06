import * as Domain from "@alchemy.run/domain"
import { ApiKeyId } from "./ApiKey.id.ts"
import { ApiKeyNotFound } from "./ApiKeyNotFound.rejection.ts"

export class ApiKeyArchived extends Domain.Event("api_key.archived", {}) {}

export class ArchiveApiKey extends Domain.Command("ArchiveApiKey", {
	input: {
		api_key_id: ApiKeyId,
	},
	events: [ApiKeyArchived],
	rejects: [ApiKeyNotFound],
}) {}
