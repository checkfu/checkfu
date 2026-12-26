import { normalizeAgentCreateBody } from "@checkfu/sdk/AgentInput"
import type { CreateAgentBody, CreateAutomationBody } from "@checkfu/sdk/Api"
import { normalizeFileMount } from "@checkfu/sdk/PathSegment"
import { canonicalRepositoryUrl } from "@checkfu/sdk/Repository"
import { canonicalJson } from "@checkfu/sdk/CanonicalJson"
import { DEFAULT_AUTOMATION_GRAPH } from "@checkfu/sdk/Schemas"

import type { JsonAutomation } from "@checkfu/sdk/client"

export const resourceKinds = [
	"agent",
	"environment",
	"automation",
	"memory_store",
	"vault",
	"webhook",
	"budget",
] as const
export type ResourceKind = (typeof resourceKinds)[number]

/** Every kind a project file can declare: the API resources and the channels that put agents on chat. */
export const projectKinds = [...resourceKinds, "channel"] as const
export type ProjectKind = (typeof projectKinds)[number]

export const maxProjectSourceBytes = 2 * 1024 * 1024

export const canonicalProjectJson = canonicalJson

/** The text a lock file hashes. Lock files already saved hash every agent with this harness. */
export const lockedProjectJson = (definition: { readonly kind: string; readonly body: object }) =>
	canonicalJson(
		definition.kind === "agent"
			? { ...definition, body: { ...definition.body, harness: "pi" } }
			: definition,
	)

export const agentProjectDefinition = (body: CreateAgentBody) => ({
	kind: "agent" as const,
	body: normalizeAgentCreateBody(body),
})

type SavedAutomation = Pick<
	JsonAutomation,
	| "name"
	| "description"
	| "agent"
	| "environment_id"
	| "initial_events"
	| "schedule"
	| "resources"
	| "vault_ids"
	| "mcp_server_credentials"
	| "machine_credentials"
	| "custom_tools"
	| "approvals"
	| "metadata"
	| "start"
	| "nodes"
	| "connections"
	| "run_budget_micro_usd"
	| "platform_triggers"
	| "polling"
>

export const automationSessionDefaults = {
	resources: [],
	vault_ids: [],
	mcp_server_credentials: [],
	machine_credentials: [],
	custom_tools: "refuse",
	approvals: "refuse",
} as const

const unlessEmpty = <K extends string, V>(key: K, list: ReadonlyArray<V> | undefined) =>
	list === undefined || list.length === 0 ? {} : { [key]: list }

const unlessDefaultGraph = <Nodes extends JsonAutomation["nodes"]>(
	start: JsonAutomation["start"] | undefined,
	nodes: Nodes | undefined,
) =>
	(start === undefined && nodes === undefined) ||
	canonicalJson({ start, nodes }) === canonicalJson(DEFAULT_AUTOMATION_GRAPH)
		? {}
		: {
				...(start === undefined ? {} : { start }),
				...(nodes === undefined ? {} : { nodes }),
			}

export const savedAutomationDefinition = ({
	name,
	description,
	agent,
	environment_id,
	initial_events,
	schedule,
	resources,
	vault_ids,
	mcp_server_credentials,
	machine_credentials,
	custom_tools,
	approvals,
	metadata,
	start,
	nodes,
	connections,
	run_budget_micro_usd,
	platform_triggers,
	polling,
}: SavedAutomation) => ({
	kind: "automation" as const,
	body: {
		name,
		description,
		...(agent === null
			? {}
			: {
					agent: {
						type: "agent" as const,
						id: agent.id,
						...(agent.profile === undefined
							? { version: agent.version }
							: { profile: agent.profile }),
					},
				}),
		...(environment_id === null ? {} : { environment_id }),
		...(initial_events === null ? {} : { initial_events }),
		schedule,
		...unlessEmpty("resources", resources),
		...unlessEmpty("vault_ids", vault_ids),
		...unlessEmpty("mcp_server_credentials", mcp_server_credentials),
		...unlessEmpty("machine_credentials", machine_credentials),
		...(custom_tools === automationSessionDefaults.custom_tools ? {} : { custom_tools }),
		...(approvals === "wait" ? { approvals } : {}),
		...(Object.keys(metadata).length === 0 ? {} : { metadata }),
		...unlessDefaultGraph(start, nodes),
		...(connections === undefined || Object.keys(connections).length === 0 ? {} : { connections }),
		...(run_budget_micro_usd === undefined ? {} : { run_budget_micro_usd }),
		...unlessEmpty("platform_triggers", platform_triggers),
		...(polling === undefined ? {} : { polling }),
	},
})

export const automationProjectDefinition = ({
	name,
	description,
	agent,
	environment_id,
	initial_events,
	schedule,
	resources,
	vault_ids,
	mcp_server_credentials,
	machine_credentials,
	custom_tools,
	approvals,
	metadata,
	start,
	nodes,
	connections,
	run_budget_micro_usd,
	platform_triggers,
	polling,
}: CreateAutomationBody) => ({
	kind: "automation" as const,
	body: {
		name,
		description: description ?? null,
		...(agent === undefined
			? {}
			: {
					agent:
						typeof agent === "string"
							? agent
							: agent.version === undefined && agent.profile === undefined
								? agent.id
								: agent,
				}),
		...(environment_id === undefined ? {} : { environment_id }),
		...(initial_events === undefined
			? {}
			: {
					initial_events: [
						{
							type: "user.message" as const,
							content: [
								{
									type: "text" as const,
									text: initial_events
										.flatMap((event) => event.content.map((block) => block.text))
										.join("\n"),
								},
							],
						},
					],
				}),
		schedule: schedule ?? null,
		...unlessEmpty(
			"resources",
			resources?.map((resource) =>
				resource.type === "file"
					? normalizeFileMount(resource)
					: resource.type === "github_repository"
						? { ...resource, url: canonicalRepositoryUrl(resource.url) }
						: resource,
			),
		),
		...unlessEmpty("vault_ids", vault_ids),
		...unlessEmpty("mcp_server_credentials", mcp_server_credentials),
		...unlessEmpty("machine_credentials", machine_credentials),
		...(custom_tools === undefined || custom_tools === automationSessionDefaults.custom_tools
			? {}
			: { custom_tools }),
		...(approvals === "wait" ? { approvals } : {}),
		...(metadata === undefined || Object.keys(metadata).length === 0 ? {} : { metadata }),
		...unlessDefaultGraph(start, nodes),
		...(connections === undefined || Object.keys(connections).length === 0 ? {} : { connections }),
		...(run_budget_micro_usd === undefined ? {} : { run_budget_micro_usd }),
		...unlessEmpty("platform_triggers", platform_triggers),
		...(polling === undefined || polling === null ? {} : { polling }),
	},
})
