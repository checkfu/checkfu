import {
	CreateAgentBody,
	CreateAutomationBody,
	CreateDeploymentBody,
	CreateEnvironmentBody,
	CreateMemoryStoreBody,
	CreateVaultBody,
} from "@checkfu/sdk/Api"
import { MAX_SESSION_VAULTS } from "@checkfu/sdk/Limits"
import {
	AutomationSessionResourceInput,
	MAX_SESSION_RESOURCES,
	MemoryStoreParams,
	PositiveInt,
} from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"

const RelativeResourcePath = Schema.String.check(Schema.isMinLength(1)).annotate({
	description: "Resource ID or a path to a resource file relative to this definition.",
})

const metadata = (kind: string) => ({
	type: Schema.optionalKey(Schema.Literal(kind)),
	$schema: Schema.optionalKey(Schema.String),
})

const scheduledProject = (kind: "automation" | "deployment") =>
	Schema.Struct({
		...(kind === "deployment" ? CreateDeploymentBody.fields : CreateAutomationBody.fields),
		...metadata(kind),
		vault_ids: Schema.optionalKey(
			Schema.Array(RelativeResourcePath).check(Schema.isMaxLength(MAX_SESSION_VAULTS)),
		),
		resources: Schema.optionalKey(
			Schema.Array(
				Schema.Union([
					...AutomationSessionResourceInput.members.filter(
						(resource) => resource !== MemoryStoreParams,
					),
					Schema.Struct({ ...MemoryStoreParams.fields, memory_store_id: RelativeResourcePath }),
				]),
			)
				.check(Schema.isMaxLength(MAX_SESSION_RESOURCES))
				.annotate({
					description: "Resources to mount for each run. Use a Vault for repository authorization.",
				}),
		),
		agent: Schema.Union([
			CreateAutomationBody.fields.agent,
			Schema.Struct({
				path: Schema.String.check(Schema.isMinLength(1)),
				version: Schema.optionalKey(PositiveInt),
			}),
		]),
	})

export const projectSchemas = {
	agent: Schema.Struct({ ...CreateAgentBody.fields, ...metadata("agent") }),
	environment: Schema.Struct({ ...CreateEnvironmentBody.fields, ...metadata("environment") }),
	memory_store: Schema.Struct({ ...CreateMemoryStoreBody.fields, ...metadata("memory_store") }),
	vault: Schema.Struct({ ...CreateVaultBody.fields, ...metadata("vault") }),
	automation: scheduledProject("automation"),
	deployment: scheduledProject("deployment"),
}
