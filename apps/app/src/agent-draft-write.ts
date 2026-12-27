import { normalizeAgentCreateBody } from "@checkfu/sdk/AgentInput"
import type { CreateAgentBody } from "@checkfu/sdk/Api"
import type { JsonAgent } from "@checkfu/sdk/client"
import { duplicateJsonMember } from "@checkfu/authoring/json-members"
import type { ResourceMetadata } from "@checkfu/sdk/Schemas"
import {
	parseCustomToolSchema,
	customToolFieldsOf,
	exactOrTrimmed,
	gitIdentityOf,
	same,
	settingKeys,
	settingsOfAgent,
	serverOf,
	toolKey,
	toolsetOf,
} from "./agent-draft.ts"
import type { AgentDraft, CustomToolDraft } from "./agent-draft.ts"

const gitIdentityField = (draft: AgentDraft) => {
	const identity = gitIdentityOf(draft)
	return identity === null ? {} : { git_identity: identity }
}

const serversOf = (draft: AgentDraft, preserveSaved: boolean) =>
	draft.servers.map((server) => serverOf(server, preserveSaved))

const customToolOf = (tool: CustomToolDraft) => {
	const parsed = parseCustomToolSchema(tool.schema, duplicateJsonMember)
	if ("error" in parsed) {
		throw new Error(parsed.error)
	}
	return { ...tool.stored, ...customToolFieldsOf(tool), input_schema: parsed.schema }
}

const toolsOf = (draft: AgentDraft, preserveSaved: boolean) => {
	const candidates = [
		...draft.servers.flatMap((server) =>
			toolsetOf(server, preserveSaved).map((tool) => ({ tool, saved: server.stored })),
		),
		...draft.customTools.map((custom) => ({ tool: customToolOf(custom), saved: custom.stored })),
		...(draft.apis ?? []).map((api) => ({ tool: api, saved: api })),
		...(draft.builtins === undefined ? [] : [{ tool: draft.builtins, saved: draft.builtins }]),
		...(draft.otherTools ?? []).map((tool) => ({ tool, saved: tool })),
	]
	const positions = new Map(draft.toolOrder.map((key, index) => [key, index]))
	const position = ({ tool, saved }: (typeof candidates)[number]): number =>
		positions.get(toolKey(saved ?? tool)) ?? draft.toolOrder.length
	candidates.sort((a, b) => position(a) - position(b))
	return candidates.map(({ tool }) => tool)
}

const modelOf = (draft: AgentDraft, id: string) =>
	draft.modelCredential === undefined &&
	draft.modelEffort === undefined &&
	draft.modelFallbacks === undefined
		? id
		: {
				id,
				...(draft.modelCredential === undefined
					? {}
					: { provider_credential_id: draft.modelCredential }),
				...(draft.modelFallbacks === undefined ? {} : { fallbacks: draft.modelFallbacks }),
				...(draft.modelEffort === undefined ? {} : { effort: draft.modelEffort }),
			}

export const bodyOf = (draft: AgentDraft) => ({
	name: draft.name.trim(),
	...(draft.repliesOnly ? { replies_only: true } : {}),
	model: modelOf(draft, draft.model.trim()),
	system: draft.system,
	description: draft.description,
	...gitIdentityField(draft),
	...(draft.metadata === undefined ? {} : { metadata: draft.metadata }),
	mcp_servers: serversOf(draft, false),
	tools: toolsOf(draft, false),
	...settingsOfAgent(draft),
})

export const editSourceBody = (draft: AgentDraft) =>
	({
		name: exactOrTrimmed(draft.name, draft.savedName),
		...(draft.repliesOnly ? { replies_only: true } : {}),
		model: modelOf(draft, exactOrTrimmed(draft.model, draft.savedModel)),
		system: draft.system,
		description: draft.description,
		...gitIdentityField(draft),
		...(draft.metadata === undefined ? {} : { metadata: draft.metadata }),
		mcp_servers: serversOf(draft, true),
		tools: toolsOf(draft, true),
		...settingsOfAgent(draft),
	}) satisfies CreateAgentBody

export const changesFrom = (base: JsonAgent, draft: AgentDraft) =>
	changesFromSource(base, editSourceBody(draft))

export const metadataMap = (metadata: ResourceMetadata | undefined) =>
	new Map(Object.entries(metadata ?? {}))

export const metadataEdits = (
	before: ResourceMetadata | undefined,
	after: ResourceMetadata | undefined,
) => {
	const base = metadataMap(before)
	const desired = metadataMap(after)
	return [...new Set([...base.keys(), ...desired.keys()])].flatMap((key) => {
		const next = desired.get(key)
		return base.get(key) === next ? [] : [[key, next ?? null] as const]
	})
}

export const changesFromSource = (from: JsonAgent, source: CreateAgentBody) => {
	const body = normalizeAgentCreateBody(source)
	const servers = body.mcp_servers ?? []
	const tools = body.tools ?? []
	// YAML is a complete definition. Removing a key resets its value.
	const settings = settingKeys.flatMap((key) => {
		const empty = key === "skills" || key === "memory_stores" || key === "handoff_tools" ? [] : null
		const value = source[key] ?? empty
		return same(from[key] ?? empty, value) ? [] : [[key, value] as const]
	})
	const metadata = metadataEdits(from.metadata, body.metadata)
	const repliesOnly = body.replies_only === true
	return {
		...(body.name === from.name ? {} : { name: body.name }),
		...(repliesOnly === (from.replies_only === true) ? {} : { replies_only: repliesOnly }),
		...(body.model.id === from.model.id &&
		(body.model.fallbacks === undefined ||
			same(body.model.fallbacks, from.model.fallbacks ?? [])) &&
		(body.model.effort === undefined || body.model.effort === (from.model.effort ?? null)) &&
		(body.model.provider_credential_id ?? null) === (from.model.provider_credential_id ?? null)
			? {}
			: {
					model:
						body.model.provider_credential_id === undefined &&
						from.model.provider_credential_id !== null &&
						from.model.provider_credential_id !== undefined
							? { ...body.model, provider_credential_id: null }
							: body.model,
				}),
		...(body.system === from.system ? {} : { system: body.system }),
		...(body.description === from.description ? {} : { description: body.description }),
		...(same(body.git_identity ?? null, from.git_identity ?? null)
			? {}
			: { git_identity: body.git_identity ?? null }),
		...(metadata.length === 0 ? {} : { metadata: Object.fromEntries(metadata) }),
		...(same(servers, from.mcp_servers) && same(tools, from.tools)
			? {}
			: { mcp_servers: servers, tools }),
		...Object.fromEntries(settings),
	}
}
