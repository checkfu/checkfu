import * as Domain from "@alchemy.run/domain"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { ApiKeyAlreadyExists } from "./ApiKeyAlreadyExists.rejection.ts"
import { ApiKeyId } from "./ApiKey.id.ts"
import { ApiKeyName, MAX_WORKSPACE_ID_LENGTH } from "@checkfu/sdk/Schemas"

export const ApiKeySecretHash = Schema.String.check(Schema.isMinLength(1))

export const OptionalApiKeyWorkspaceId = Schema.String.check(
	Schema.isMaxLength(MAX_WORKSPACE_ID_LENGTH),
).pipe(
	Schema.withDecodingDefaultKey(Effect.succeed("")),
	Schema.withConstructorDefault(Effect.succeed("")),
)

export class ApiKeyCreated extends Domain.Event("api_key.created", {
	name: ApiKeyName,
	hint: Schema.String,
	secret_hash: ApiKeySecretHash,
	workspace_id: OptionalApiKeyWorkspaceId,
}) {}

export class CreateApiKey extends Domain.Command("CreateApiKey", {
	input: {
		api_key_id: ApiKeyId,
		name: ApiKeyName,
		hint: Schema.String,
		secret_hash: ApiKeySecretHash,
		workspace_id: OptionalApiKeyWorkspaceId,
	},
	events: [ApiKeyCreated],
	rejects: [ApiKeyAlreadyExists],
}) {}
