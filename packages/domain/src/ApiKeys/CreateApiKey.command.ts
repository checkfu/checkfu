import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { ApiKeyAlreadyExists } from "./ApiKeyAlreadyExists.rejection.ts"
import { ApiKeyId } from "./ApiKey.id.ts"
import { ApiKeyName } from "@checkfu/sdk/Schemas"

export const ApiKeySecretHash = Schema.String.check(Schema.isMinLength(1))

export class ApiKeyCreated extends Domain.Event("api_key.created", {
	name: ApiKeyName,
	hint: Schema.String,
	secret_hash: ApiKeySecretHash,
}) {}

export class CreateApiKey extends Domain.Command("CreateApiKey", {
	input: {
		api_key_id: ApiKeyId,
		name: ApiKeyName,
		hint: Schema.String,
		secret_hash: ApiKeySecretHash,
	},
	events: [ApiKeyCreated],
	rejects: [ApiKeyAlreadyExists],
}) {}
