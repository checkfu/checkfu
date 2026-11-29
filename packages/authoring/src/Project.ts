import { normalizeAgentCreateBody } from "@checkfu/sdk/AgentInput"
import type { CreateAgentBody, CreateDeploymentBody } from "@checkfu/sdk/Api"
import { normalizeFileMount } from "@checkfu/sdk/PathSegment"

import type { JsonAutomation } from "@checkfu/sdk/client"

export const resourceKinds = [
	"agent",
	"environment",
	"automation",
	"memory_store",
	"vault",
] as const
export type ResourceKind = (typeof resourceKinds)[number]

export const maxProjectSourceBytes = 2 * 1024 * 1024

export const canonicalProjectJson = (value: unknown): string =>
	JSON.stringify(value, (_key, entry: unknown) =>
		typeof entry === "object" && entry !== null && !Array.isArray(entry)
			? Object.fromEntries(Object.entries(entry).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
			: entry,
	) ?? "null"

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
	| "resources"
	| "vault_ids"
	| "mcp_server_credentials"
	| "machine_credentials"
	| "custom_tools"
> & { readonly schedule: Exclude<CreateDeploymentBody["schedule"], undefined> }

export const automationSessionDefaults = {
	resources: [],
	vault_ids: [],
	mcp_server_credentials: [],
	machine_credentials: [],
	custom_tools: "refuse",
} as const

const unlessEmpty = <K extends string, V>(key: K, list: ReadonlyArray<V> | undefined) =>
	list === undefined || list.length === 0 ? {} : { [key]: list }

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
}: SavedAutomation) => ({
	kind: "automation" as const,
	body: {
		name,
		description,
		agent: { type: "agent" as const, id: agent.id, version: agent.version },
		environment_id,
		initial_events,
		schedule,
		...unlessEmpty("resources", resources),
		...unlessEmpty("vault_ids", vault_ids),
		...unlessEmpty("mcp_server_credentials", mcp_server_credentials),
		...unlessEmpty("machine_credentials", machine_credentials),
		...(custom_tools === automationSessionDefaults.custom_tools ? {} : { custom_tools }),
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
}: CreateDeploymentBody) => ({
	kind: "automation" as const,
	body: {
		name,
		description: description ?? null,
		agent: typeof agent === "string" ? agent : agent.version === undefined ? agent.id : agent,
		environment_id,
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
		schedule: schedule ?? null,
		...(resources === undefined
			? {}
			: {
					resources: resources.map((resource) =>
						resource.type === "file" ? normalizeFileMount(resource) : resource,
					),
				}),
		...(vault_ids === undefined ? {} : { vault_ids }),
		...(mcp_server_credentials === undefined ? {} : { mcp_server_credentials }),
		...unlessEmpty("machine_credentials", machine_credentials),
		...(custom_tools === undefined ? {} : { custom_tools }),
	},
})
