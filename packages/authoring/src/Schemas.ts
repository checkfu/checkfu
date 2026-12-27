import {
	AgentProfileName,
	CreateAgentBody,
	CreateAutomationBody,
	CreateBudgetBody,
	CreateEnvironmentBody,
	CreateMemoryStoreBody,
	CreateVaultBody,
	CreateWebhookBody,
} from "@checkfu/sdk/Api"
import { MAX_SESSION_VAULTS } from "@checkfu/sdk/Limits"
import {
	AgentSubagents,
	AutomationAgentNode,
	AutomationBatchNode,
	AutomationNode,
	AutomationNodeId,
	AutomationSessionResourceInput,
	MAX_SESSION_RESOURCES,
	MAX_WEBHOOK_FILTER_IDS,
	MAX_SUBAGENT_AGENTS,
	MemoryStoreParams,
	PositiveInt,
	WebhookFilters,
} from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"
import * as Struct from "effect/Struct"
import { ChannelDefinition } from "./Channel.ts"

export const projectSourceExtension =
	/\.(?:[yY][aA]?[mM][lL]|[jJ][sS][oO][nN]|[mM](?:[dD]|[aA][rR][kK][dD][oO][wW][nN]))$/u
const localReferencePattern = new RegExp(`(?:^\\.|/|${projectSourceExtension.source})`, "u")
export const looksLikeProjectPath = (value: string): boolean => localReferencePattern.test(value)

const ScalarResourcePath = Schema.String.check(Schema.isPattern(localReferencePattern)).annotate({
	description: "A path to a resource file relative to this definition.",
})

const RelativeResourcePath = Schema.String.check(Schema.isMinLength(1)).annotate({
	description: "Resource ID or a path to a resource file relative to this definition.",
})

const AgentFileReference = Schema.Struct({
	path: Schema.String.check(Schema.isMinLength(1)),
	version: Schema.optionalKey(PositiveInt),
})

export const projectNodeAgentReference = Schema.Union([
	AutomationAgentNode.fields.agent.schema,
	ScalarResourcePath,
	AgentFileReference,
])

const stepEnvironmentId = Schema.optionalKey(
	Schema.Union([AutomationAgentNode.fields.environment_id.schema, ScalarResourcePath]),
)

const projectVaultIds = Schema.optionalKey(
	Schema.Array(RelativeResourcePath).check(Schema.isMaxLength(MAX_SESSION_VAULTS)),
)

const ProjectAutomationNode = Schema.Union([
	Schema.Struct({
		...AutomationAgentNode.fields,
		agent: Schema.optionalKey(projectNodeAgentReference),
		environment_id: stepEnvironmentId,
		vault_ids: projectVaultIds,
	}),
	Schema.Struct({
		...AutomationBatchNode.fields,
		agent: Schema.optionalKey(projectNodeAgentReference),
		environment_id: stepEnvironmentId,
	}).annotate({ ...Schema.resolveAnnotations(AutomationBatchNode) }),
	...AutomationNode.members.filter(
		(node) => node !== AutomationAgentNode && node !== AutomationBatchNode,
	),
]).annotate({ identifier: "AutomationNode" })

const metadata = (kind: string) => ({
	type: Schema.optionalKey(Schema.Literal(kind)),
	$schema: Schema.optionalKey(Schema.String),
})

const automationProject = Schema.Struct({
	...CreateAutomationBody.fields,
	...metadata("automation"),
	vault_ids: projectVaultIds,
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
	agent: Schema.optionalKey(
		Schema.Union([
			CreateAutomationBody.fields.agent.schema,
			ScalarResourcePath,
			Schema.Struct({
				...AgentFileReference.fields,
				profile: Schema.optionalKey(AgentProfileName),
			}),
		]),
	),
	environment_id: Schema.optionalKey(
		Schema.Union([CreateAutomationBody.fields.environment_id.schema, ScalarResourcePath]),
	),
	nodes: Schema.optionalKey(
		Schema.Record(AutomationNodeId, ProjectAutomationNode).annotate({
			description: Schema.resolveAnnotations(CreateAutomationBody.fields.nodes.schema)?.description,
		}),
	),
})

const webhookFilterReferences = Schema.optionalKey(
	Schema.Array(RelativeResourcePath).check(Schema.isMaxLength(MAX_WEBHOOK_FILTER_IDS)),
)

const agentProject = Schema.Struct({
	...CreateAgentBody.fields,
	...metadata("agent"),
	subagents: Schema.optionalKey(
		Schema.NullOr(
			Schema.Struct({
				...AgentSubagents.fields,
				agents: Schema.optionalKey(
					Schema.Array(
						Schema.Struct({
							agent_id: RelativeResourcePath,
							version: Schema.optionalKey(
								PositiveInt.annotate({
									description: "Version to use (default: the current version)",
								}),
							),
						}),
					).check(Schema.isMaxLength(MAX_SUBAGENT_AGENTS)),
				),
			}),
		).annotate({
			description: Schema.resolveAnnotations(CreateAgentBody.fields.subagents.schema)?.description,
		}),
	),
})

export const ProjectBudget = Schema.Struct(Struct.omit(CreateBudgetBody.fields, ["dry_run"]))

export const projectSchemas = {
	agent: agentProject,
	environment: Schema.Struct({ ...CreateEnvironmentBody.fields, ...metadata("environment") }),
	memory_store: Schema.Struct({ ...CreateMemoryStoreBody.fields, ...metadata("memory_store") }),
	vault: Schema.Struct({ ...CreateVaultBody.fields, ...metadata("vault") }),
	automation: automationProject,
	webhook: Schema.Struct({
		...CreateWebhookBody.fields,
		...metadata("webhook"),
		filters: Schema.optionalKey(
			Schema.Struct({
				...WebhookFilters.fields,
				agent_ids: webhookFilterReferences,
				automation_ids: webhookFilterReferences,
			}).annotate({
				description: Schema.resolveAnnotations(CreateWebhookBody.fields.filters.schema)
					?.description,
			}),
		),
	}),
	budget: Schema.Struct({
		...ProjectBudget.fields,
		...metadata("budget"),
		scope_resource_id: Schema.optionalKey(
			Schema.NullOr(RelativeResourcePath).annotate({
				description:
					"The agent an agent budget covers: its ID, or a path to its file relative to this definition.",
			}),
		),
	}),
	channel: Schema.Struct({ ...ChannelDefinition.fields, ...metadata("channel") }),
}
