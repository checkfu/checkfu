import {
	CreateAgentBody,
	CreateAutomationBody,
	CreateEnvironmentBody,
	CreateMemoryStoreBody,
	CreateSessionResource,
	CreateVaultBody,
} from "@checkfu/sdk/Api"
import { MAX_SESSION_RESOURCES, MemoryStoreParams, PositiveInt } from "@checkfu/sdk/Schemas"
import { MAX_SESSION_VAULTS } from "@checkfu/sdk/Limits"
import * as Schema from "effect/Schema"

const RelativeResourcePath = Schema.String.check(Schema.isMinLength(1)).annotate({
	description: "Resource ID or a path to a resource file relative to this definition.",
})

const metadata = (kind: string) => ({
	type: Schema.optionalKey(Schema.Literal(kind)),
	$schema: Schema.optionalKey(Schema.String),
})

export const projectSchemas = {
	agent: Schema.Struct({ ...CreateAgentBody.fields, ...metadata("agent") }),
	environment: Schema.Struct({ ...CreateEnvironmentBody.fields, ...metadata("environment") }),
	memory_store: Schema.Struct({ ...CreateMemoryStoreBody.fields, ...metadata("memory_store") }),
	vault: Schema.Struct({ ...CreateVaultBody.fields, ...metadata("vault") }),
	automation: Schema.Struct({
		...CreateAutomationBody.fields,
		...metadata("automation"),
		vault_ids: Schema.optionalKey(
			Schema.Array(RelativeResourcePath).check(Schema.isMaxLength(MAX_SESSION_VAULTS)),
		),
		resources: Schema.optionalKey(
			Schema.Array(
				Schema.Union([
					...CreateSessionResource.members,
					Schema.Struct({ ...MemoryStoreParams.fields, memory_store_id: RelativeResourcePath }),
				]),
			).check(Schema.isMaxLength(MAX_SESSION_RESOURCES)),
		),
		agent: Schema.Union([
			CreateAutomationBody.fields.agent,
			Schema.Struct({
				path: Schema.String.check(Schema.isMinLength(1)),
				version: Schema.optionalKey(PositiveInt),
			}),
		]),
	}),
}
