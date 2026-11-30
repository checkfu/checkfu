import type { AgentHarness, ProviderCredentialId, ResourceMetadata } from "@checkfu/sdk/Schemas"
import { canonicalProjectJson } from "@checkfu/authoring/project"
import {
	DEFAULT_AGENT_HARNESS,
	isAgentHarness,
	normalizeAgentCreateBody,
} from "@checkfu/sdk/AgentInput"
import type { AgentToolInput, CreateAgentBody } from "@checkfu/sdk/Api"
import type { JsonAgent } from "@checkfu/sdk/client"
import { parseJsonObject } from "./json-boundary.ts"

type InputSchema = Extract<
	NonNullable<CreateAgentBody["tools"]>[number],
	{ readonly type: "custom" }
>["input_schema"]

export type Policy = "always_allow" | "always_ask"

export const isPolicy = (value: string): value is Policy =>
	value === "always_allow" || value === "always_ask"

type StoredToolset = Extract<JsonAgent["tools"][number], { readonly type: "mcp_toolset" }>
type StoredCustomTool = Extract<JsonAgent["tools"][number], { readonly type: "custom" }>
type OpenApiTool = Extract<AgentToolInput, { readonly type: "openapi_toolset" }>

const schemaText = (schema: unknown): string => JSON.stringify(schema, null, 2)

interface ToolOverride {
	readonly name: string
	readonly policy: Policy | ""
	readonly enabled?: boolean | undefined
	readonly savedName?: string
}

export interface ServerDraft {
	readonly row: string
	readonly name: string
	readonly url: string
	readonly fallback: Policy | ""
	readonly defaultEnabled?: boolean | undefined
	readonly overrides: ReadonlyArray<ToolOverride>
	readonly stored: StoredToolset | undefined
	readonly savedUrl?: string
}

export interface CustomToolDraft {
	readonly name: string
	readonly description: string
	readonly schema: string
	readonly stored?: StoredCustomTool
	readonly savedDescription?: string | undefined
}

export interface AgentDraft {
	readonly name: string
	readonly harness: AgentHarness | ""
	readonly model: string
	readonly modelCredential?: ProviderCredentialId | null | undefined
	readonly system: string | null
	readonly description: string | null
	readonly metadata?: ResourceMetadata | undefined
	readonly servers: ReadonlyArray<ServerDraft>
	readonly customTools: ReadonlyArray<CustomToolDraft>
	readonly apis?: ReadonlyArray<OpenApiTool>
	readonly toolOrder: ReadonlyArray<string>
	readonly savedName?: string | undefined
	readonly savedModel?: string | undefined
}

const FIELDS = ["name", "harness", "model", "system", "description"] as const

const FIELD_LABELS: Record<(typeof FIELDS)[number], string> = {
	name: "name",
	harness: "harness",
	model: "model",
	system: "system prompt",
	description: "description",
}

export const emptyDraft: AgentDraft = {
	name: "",
	harness: DEFAULT_AGENT_HARNESS,
	model: "",
	system: null,
	description: null,
	servers: [],
	customTools: [],
	toolOrder: [],
}

const same = (a: unknown, b: unknown): boolean =>
	canonicalProjectJson(a) === canonicalProjectJson(b)

const savedRow = (name: string): string => `saved:${name}`

const toolKey = (
	tool: JsonAgent["tools"][number] | NonNullable<CreateAgentBody["tools"]>[number],
): string =>
	tool.type === "custom"
		? `custom:${tool.name}`
		: tool.type === "openapi_toolset"
			? `openapi:${tool.name}`
			: `mcp:${tool.mcp_server_name}`

export const newServer = (): ServerDraft => ({
	row: `new:${crypto.randomUUID()}`,
	name: "",
	url: "",
	fallback: "",
	overrides: [],
	stored: undefined,
})

const settingsOf = (toolset: StoredToolset | undefined) => ({
	fallback: toolset?.default_config?.permission_policy?.type ?? ("" as const),
	defaultEnabled: toolset?.default_config?.enabled,
	overrides: (toolset?.configs ?? []).map((config): ToolOverride => ({
		name: config.name,
		policy: config.permission_policy?.type ?? "",
		enabled: config.enabled,
		savedName: config.name,
	})),
})

export const withServer = (draft: AgentDraft, next: ServerDraft): AgentDraft => ({
	...draft,
	servers: draft.servers.map((server) => (server.row === next.row ? next : server)),
})

export const withoutServer = (draft: AgentDraft, row: string): AgentDraft => ({
	...draft,
	servers: draft.servers.filter((server) => server.row !== row),
})

export const draftOf = ({
	harness = DEFAULT_AGENT_HARNESS,
	...input
}: Omit<CreateAgentBody, "harness"> & { readonly harness?: string | undefined }): AgentDraft => {
	const agent = normalizeAgentCreateBody(input)
	return {
		name: agent.name,
		harness: isAgentHarness(harness) ? harness : "",
		model: agent.model.id,
		...(agent.model.provider_credential_id === undefined
			? {}
			: { modelCredential: agent.model.provider_credential_id }),
		savedName: agent.name,
		savedModel: agent.model.id,
		toolOrder: (agent.tools ?? []).map(toolKey),
		system: agent.system,
		description: agent.description,
		...(input.metadata === undefined ? {} : { metadata: input.metadata }),
		servers: (agent.mcp_servers ?? []).map(({ name, url }) => {
			const toolset = (agent.tools ?? []).flatMap((tool) =>
				tool.type === "mcp_toolset" && tool.mcp_server_name === name ? [tool] : [],
			)[0]
			return {
				row: savedRow(name),
				name,
				url,
				savedUrl: url,
				...settingsOf(toolset),
				stored: toolset,
			}
		}),
		apis: (agent.tools ?? []).filter((tool) => tool.type === "openapi_toolset"),
		customTools: (agent.tools ?? []).flatMap((tool) =>
			tool.type === "custom"
				? [
						{
							name: tool.name,
							description: tool.description,
							schema: schemaText(tool.input_schema),
							stored: tool,
						},
					]
				: [],
		),
	}
}

const SERVER_NAME = /^[A-Za-z0-9-]+(?:_[A-Za-z0-9-]+)*$/u
const CUSTOM_TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/u

const parseSchema = (text: string): InputSchema | undefined => parseJsonObject<InputSchema>(text)

export interface DraftProblems {
	readonly servers: ReadonlyMap<number, string>
	readonly customTools: ReadonlyMap<number, string>
}

const duplicates = (names: ReadonlyArray<string>, index: number): boolean =>
	names.indexOf(names[index] ?? "") !== index

export const problemsOf = (draft: AgentDraft): DraftProblems => {
	const serverNames = draft.servers.map((server) => server.name.trim())
	const toolNames = draft.customTools.map((tool) => tool.name.trim())
	const servers = new Map<number, string>()
	draft.servers.forEach((server, index) => {
		const name = serverNames[index] ?? ""
		if (name.length > 32 || !SERVER_NAME.test(name)) {
			servers.set(
				index,
				"Use up to 32 letters, digits, hyphens and single underscores, not starting or ending with an underscore.",
			)
		} else if (duplicates(serverNames, index)) {
			servers.set(index, `Another server is already named ${name}.`)
		} else if (server.url.trim() === "") {
			servers.set(index, "Give the server's URL.")
		} else if (server.overrides.some((override) => override.name === "")) {
			servers.set(index, "Name each tool you set a permission for.")
		} else if (new Set(server.overrides.map(({ name }) => name)).size !== server.overrides.length) {
			servers.set(index, "Set at most one permission for each tool.")
		}
	})
	const customTools = new Map<number, string>()
	draft.customTools.forEach((tool, index) => {
		if (!CUSTOM_TOOL_NAME.test(toolNames[index] ?? "")) {
			customTools.set(index, "Use 1 to 64 letters, digits, underscores or hyphens.")
		} else if (duplicates(toolNames, index)) {
			customTools.set(index, `Another custom tool is already named ${toolNames[index]}.`)
		} else if (tool.description.trim() === "") {
			customTools.set(index, "Describe what the tool does; the model reads it.")
		} else if (parseSchema(tool.schema) === undefined) {
			customTools.set(index, "The input schema must be a JSON object.")
		} else if (parseSchema(tool.schema)?.["type"] !== "object") {
			customTools.set(index, 'The input schema must have "type": "object".')
		}
	})
	return { servers, customTools }
}

export const hasProblems = (problems: DraftProblems): boolean =>
	problems.servers.size > 0 || problems.customTools.size > 0

const exactOrTrimmed = (value: string, saved: string | undefined): string =>
	value === saved ? value : value.trim()

const serverOf = (server: ServerDraft, preserveSaved: boolean) => ({
	type: "url" as const,
	name: server.name.trim(),
	url: exactOrTrimmed(server.url, preserveSaved ? server.savedUrl : undefined),
})

const serversOf = (draft: AgentDraft, preserveSaved: boolean) =>
	draft.servers.map((server) => serverOf(server, preserveSaved))

const permissionConfig = (policy: Policy | "", enabled: boolean | undefined) => ({
	...(policy === "" ? {} : { permission_policy: { type: policy } }),
	...(enabled === undefined ? {} : { enabled }),
})

const toolsetOf = (server: ServerDraft, preserveEmpty: boolean) => {
	const name = server.name.trim()
	const settings = {
		fallback: server.fallback,
		defaultEnabled: server.defaultEnabled,
		overrides: server.overrides,
	}
	const hasDefault = server.fallback !== "" || server.defaultEnabled !== undefined
	const empty = !hasDefault && server.overrides.length === 0
	if (
		server.stored !== undefined &&
		(preserveEmpty || !empty) &&
		same(settings, settingsOf(server.stored))
	) {
		return [{ ...server.stored, mcp_server_name: name }]
	}
	if (empty) {
		return []
	}
	return [
		{
			type: "mcp_toolset" as const,
			mcp_server_name: name,
			...(hasDefault
				? { default_config: permissionConfig(server.fallback, server.defaultEnabled) }
				: {}),
			...(server.overrides.length === 0
				? {}
				: {
						configs: server.overrides.map(({ name, policy, enabled }) => ({
							name,
							...permissionConfig(policy, enabled),
						})),
					}),
		},
	]
}

const customToolOf = (tool: CustomToolDraft): StoredCustomTool => ({
	type: "custom",
	name: tool.name === tool.stored?.name ? tool.name : tool.name.trim(),
	description: exactOrTrimmed(tool.description, tool.savedDescription ?? tool.stored?.description),
	input_schema: parseSchema(tool.schema) ?? {},
})

const toolsOf = (draft: AgentDraft, preserveSaved: boolean) => {
	const candidates = [
		...draft.servers.flatMap((server) =>
			toolsetOf(server, preserveSaved).map((tool) => ({ tool, saved: server.stored })),
		),
		...draft.customTools.map((custom) => ({ tool: customToolOf(custom), saved: custom.stored })),
		...(draft.apis ?? []).map((api) => ({ tool: api, saved: api })),
	]
	const positions = new Map(draft.toolOrder.map((key, index) => [key, index]))
	const position = ({ tool, saved }: (typeof candidates)[number]): number =>
		positions.get(toolKey(saved ?? tool)) ?? draft.toolOrder.length
	candidates.sort((a, b) => position(a) - position(b))
	return candidates.map(({ tool }) => tool)
}

const modelOf = (draft: AgentDraft, id: string) =>
	draft.modelCredential === undefined ? id : { id, provider_credential_id: draft.modelCredential }

export const bodyOf = (draft: AgentDraft) => ({
	name: draft.name.trim(),
	...(draft.harness === "" || draft.harness === DEFAULT_AGENT_HARNESS
		? {}
		: { harness: draft.harness }),
	model: modelOf(draft, draft.model.trim()),
	system: draft.system,
	description: draft.description,
	...(draft.metadata === undefined ? {} : { metadata: draft.metadata }),
	mcp_servers: serversOf(draft, false),
	tools: toolsOf(draft, false),
})

export const editSourceBody = (draft: AgentDraft) =>
	({
		name: exactOrTrimmed(draft.name, draft.savedName),
		...(draft.harness === "" || draft.harness === DEFAULT_AGENT_HARNESS
			? {}
			: { harness: draft.harness }),
		model: modelOf(draft, exactOrTrimmed(draft.model, draft.savedModel)),
		system: draft.system,
		description: draft.description,
		...(draft.metadata === undefined ? {} : { metadata: draft.metadata }),
		mcp_servers: serversOf(draft, true),
		tools: toolsOf(draft, true),
	}) satisfies CreateAgentBody

export const changesFrom = (base: JsonAgent, draft: AgentDraft) =>
	changesFromSource(base, editSourceBody(draft))

const metadataMap = (metadata: ResourceMetadata | undefined) =>
	new Map(Object.entries(metadata ?? {}))

const metadataEdits = (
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

const rebaseMetadata = (
	before: ResourceMetadata | undefined,
	mine: ResourceMetadata | undefined,
	latest: ResourceMetadata | undefined,
) => {
	const base = metadataMap(before)
	const current = metadataMap(latest)
	let overlapping = false
	for (const [key, value] of metadataEdits(before, mine)) {
		const saved = current.get(key)
		overlapping ||= saved !== base.get(key) && (saved ?? null) !== value
		if (value === null) {
			current.delete(key)
		} else {
			current.set(key, value)
		}
	}
	return { metadata: current.size === 0 ? undefined : Object.fromEntries(current), overlapping }
}

const rebaseOpenApi = (
	before: AgentDraft["apis"],
	mine: AgentDraft["apis"],
	latest: AgentDraft["apis"],
) => {
	const byName = (tools: AgentDraft["apis"]) =>
		new Map((tools ?? []).map((tool) => [tool.name, tool] as const))
	const base = byName(before)
	const desired = byName(mine)
	const current = byName(latest)
	const overlapping: Array<string> = []
	for (const name of new Set([...base.keys(), ...desired.keys()])) {
		const previous = base.get(name)
		const edited = desired.get(name)
		const saved = current.get(name)
		if (same(edited, previous) || same(edited, saved)) {
			continue
		}
		if (!same(previous, saved)) {
			overlapping.push(`OpenAPI tool ${name}`)
		}
		if (edited === undefined) {
			current.delete(name)
		} else {
			current.set(name, edited)
		}
	}
	return { tools: [...current.values()], overlapping }
}

export const changesFromSource = (from: JsonAgent, source: CreateAgentBody) => {
	const body = normalizeAgentCreateBody(source)
	const servers = body.mcp_servers ?? []
	const tools = body.tools ?? []
	const metadata = metadataEdits(from.metadata, body.metadata)
	return {
		...(body.name === from.name ? {} : { name: body.name }),
		...(body.harness === from.harness ? {} : { harness: body.harness }),
		...(body.model.id === from.model.id &&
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
		...(metadata.length === 0 ? {} : { metadata: Object.fromEntries(metadata) }),
		...(same(servers, from.mcp_servers) && same(tools, from.tools)
			? {}
			: { mcp_servers: servers, tools }),
	}
}

export interface Rebased {
	readonly draft: AgentDraft
	readonly overlapping: ReadonlyArray<string>
	readonly orphaned: ReadonlyArray<string>
	readonly conflictingToolNames: ReadonlyArray<string>
}

const sameServer = (a: ServerDraft, b: ServerDraft): boolean =>
	same(serverOf(a, true), serverOf(b, true)) && same(toolsetOf(a, true), toolsetOf(b, true))

const editableServer = (server: ServerDraft) => ({
	...serverOf(server, true),
	fallback: server.fallback,
	overrides: server.overrides.flatMap(({ name, policy }) =>
		policy === "" ? [] : [{ name, policy }],
	),
})

const rebaseVisibility = (base: ServerDraft, mine: ServerDraft, latest: ServerDraft) => {
	let overlapping = false
	const choose = (
		before: boolean | undefined,
		edited: boolean | undefined,
		current: boolean | undefined,
	) => {
		if (edited === before) {
			return current
		}
		overlapping ||= current !== before && current !== edited
		return edited
	}
	const before = new Map(base.overrides.map((rule) => [rule.name, rule]))
	const current = new Map(latest.overrides.map((rule) => [rule.name, rule]))
	const identities = new Set(mine.overrides.map((rule) => rule.savedName ?? rule.name))
	const names = new Set(mine.overrides.map((rule) => rule.name))
	for (const [name, rule] of current) {
		if (before.has(name) && !identities.has(name) && before.get(name)?.enabled !== rule.enabled) {
			overlapping = true
		}
	}
	const newVisibilityRules = latest.overrides.filter(
		(rule) =>
			rule.policy === "" &&
			rule.enabled !== undefined &&
			!before.has(rule.name) &&
			!identities.has(rule.name) &&
			!names.has(rule.name),
	)
	const existingRules = mine.overrides.flatMap((rule) => {
		const identity = rule.savedName ?? rule.name
		const earlierRule = before.get(identity)
		const byIdentity = current.get(identity)
		const byName = identities.has(rule.name) ? undefined : current.get(rule.name)
		if (byIdentity !== undefined && byName !== undefined) {
			overlapping = true
			const enabled = choose(earlierRule?.enabled, rule.enabled, byIdentity.enabled)
			return [
				{
					...rule,
					savedName: byName.name,
					enabled:
						enabled === false || byName.enabled === false ? false : (enabled ?? byName.enabled),
				},
			]
		}
		const latestRule = byIdentity ?? byName
		if (latestRule !== undefined) {
			return [
				{
					...rule,
					savedName: latestRule.name,
					enabled: choose(earlierRule?.enabled, rule.enabled, latestRule.enabled),
				},
			]
		}
		if (earlierRule?.policy === "" && earlierRule.enabled !== undefined) {
			if (rule.name === identity && rule.policy === "" && rule.enabled === earlierRule.enabled) {
				return []
			}
			overlapping = true
		}
		return [rule]
	})
	const server = {
		...mine,
		defaultEnabled: choose(base.defaultEnabled, mine.defaultEnabled, latest.defaultEnabled),
		overrides: [...existingRules, ...newVisibilityRules],
	}
	return { server, overlapping }
}

const sameField = (a: AgentDraft, b: AgentDraft, field: (typeof FIELDS)[number]): boolean => {
	switch (field) {
		case "name":
			return exactOrTrimmed(a.name, a.savedName) === exactOrTrimmed(b.name, b.savedName)
		case "model":
			return (
				exactOrTrimmed(a.model, a.savedModel) === exactOrTrimmed(b.model, b.savedModel) &&
				(a.modelCredential ?? null) === (b.modelCredential ?? null)
			)
		default:
			return a[field] === b[field]
	}
}

const sameRelativeOrder = (a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean => {
	const inA = new Set(a)
	const inB = new Set(b)
	return same(
		a.filter((key) => inB.has(key)),
		b.filter((key) => inA.has(key)),
	)
}

const reconcileOrder = (
	base: ReadonlyArray<string>,
	mine: ReadonlyArray<string>,
	theirs: ReadonlyArray<string>,
) => {
	const reordered = !sameRelativeOrder(mine, base)
	const chosen = [...(reordered ? mine : theirs)]
	const other = reordered ? theirs : mine
	let next = chosen.length
	for (const key of [...other].reverse()) {
		const existing = chosen.indexOf(key)
		if (existing === -1) {
			chosen.splice(next, 0, key)
		} else {
			next = existing
		}
	}
	return {
		chosen,
		reordered,
		conflicted: reordered && !sameRelativeOrder(theirs, base) && !sameRelativeOrder(mine, theirs),
	}
}

const customDefinition = ({ description, input_schema }: StoredCustomTool) => ({
	description,
	input_schema,
})

const identifyCustomTools = (
	base: ReadonlyMap<string, CustomToolDraft>,
	tools: ReadonlyArray<CustomToolDraft>,
) => {
	const definitions = tools.map((draft) => ({ draft, tool: customToolOf(draft) }))
	const identified = new Map<string, CustomToolDraft>()
	const unassigned = definitions.filter(({ draft }) => {
		const saved = draft.stored
		if (saved === undefined || !same(base.get(toolKey(saved))?.stored, saved)) {
			return true
		}
		identified.set(toolKey(saved), draft)
		return false
	})
	for (const { draft, tool } of unassigned) {
		const key = toolKey(tool)
		identified.set(identified.has(key) ? `new:${key}` : key, draft)
	}
	const missing = [...base].filter(([key]) => !identified.has(key))
	const additions = [...identified].filter(([key]) => !base.has(key))
	const equivalent = (left: CustomToolDraft, right: CustomToolDraft) =>
		same(customDefinition(customToolOf(left)), customDefinition(customToolOf(right)))
	for (const [key, draft] of additions) {
		const matches = missing.filter(([, saved]) => equivalent(saved, draft))
		const match = matches[0]
		if (
			matches.length === 1 &&
			match !== undefined &&
			additions.filter(([, added]) => equivalent(added, match[1])).length === 1
		) {
			identified.delete(key)
			identified.set(match[0], draft)
		}
	}
	return identified
}

const customOrder = (draft: AgentDraft, identities: ReadonlyMap<string, CustomToolDraft>) => {
	const aliases = new Map(
		[...identities].map(([key, tool]) => [toolKey(tool.stored ?? customToolOf(tool)), key]),
	)
	return draft.toolOrder.map((key) => aliases.get(key) ?? key)
}

const rebaseCustomTools = (before: AgentDraft, draft: AgentDraft, latest: AgentDraft) => {
	const base = new Map(before.customTools.map((tool) => [toolKey(customToolOf(tool)), tool]))
	const mine = identifyCustomTools(base, draft.customTools)
	const theirs = identifyCustomTools(base, latest.customTools)
	const overlapping = new Set<string>()
	const names = new Set<string>()
	const conflictingNames = new Set<string>()
	const selected = new Map<string, CustomToolDraft>()
	const stored = (tool: CustomToolDraft | undefined) =>
		tool === undefined
			? undefined
			: { ...customToolOf(tool), input_schema: parseSchema(tool.schema) ?? tool.schema }
	for (const key of new Set([...base.keys(), ...theirs.keys(), ...mine.keys()])) {
		const mineDraft = mine.get(key)
		const theirDraft = theirs.get(key)
		const previous = stored(base.get(key))
		const edited = stored(mineDraft)
		const saved = stored(theirDraft)
		const local = !same(previous, edited)
		let tool = local ? mineDraft : theirDraft
		const conflict = () => {
			overlapping.add(`custom tool ${previous?.name ?? edited?.name ?? saved?.name}`)
		}
		if (local && !same(previous, saved) && !same(edited, saved)) {
			if (
				previous === undefined ||
				edited === undefined ||
				saved === undefined ||
				mineDraft === undefined ||
				theirDraft === undefined
			) {
				conflict()
			} else {
				const preferLocal = (
					baseValue: unknown,
					mineValue: unknown,
					theirValue: unknown,
				): boolean => {
					if (same(baseValue, mineValue)) {
						return false
					}
					if (!same(baseValue, theirValue) && !same(mineValue, theirValue)) {
						conflict()
					}
					return true
				}
				const descriptionDraft = preferLocal(
					previous.description,
					edited.description,
					saved.description,
				)
					? mineDraft
					: theirDraft
				tool = {
					stored: customToolOf(theirDraft),
					name: preferLocal(previous.name, edited.name, saved.name)
						? mineDraft.name
						: theirDraft.name,
					description: descriptionDraft.description,
					savedDescription:
						descriptionDraft.savedDescription ?? descriptionDraft.stored?.description,
					schema: preferLocal(previous.input_schema, edited.input_schema, saved.input_schema)
						? mineDraft.schema
						: theirDraft.schema,
				}
			}
		} else if (same(edited, saved)) {
			tool = theirs.get(key)
		} else if (tool !== undefined && theirDraft !== undefined) {
			tool = {
				...tool,
				stored: customToolOf(theirDraft),
				savedDescription: tool.savedDescription ?? tool.stored?.description,
			}
		}
		if (tool === undefined) {
			continue
		}
		const name = customToolOf(tool).name
		if (names.has(name)) {
			conflictingNames.add(name)
		}
		names.add(name)
		selected.set(key, tool)
	}
	return {
		selected,
		overlapping,
		conflictingNames: [...conflictingNames],
		mine: customOrder(draft, mine),
		theirs: customOrder(latest, theirs),
	}
}

export const rebase = (base: JsonAgent, draft: AgentDraft, latest: JsonAgent): Rebased => {
	const names = draft.customTools.map((tool) => customToolOf(tool).name)
	const repeated = new Set(names.filter((_, index) => duplicates(names, index)))
	if (repeated.size > 0) {
		return {
			draft,
			overlapping: [...repeated].map((name) => `custom tool ${name}`),
			orphaned: [],
			conflictingToolNames: [...repeated],
		}
	}
	const was = draftOf(base)
	const current = draftOf(latest)
	const metadata = rebaseMetadata(base.metadata, draft.metadata, latest.metadata)
	const apis = rebaseOpenApi(was.apis, draft.apis, current.apis)
	const custom = rebaseCustomTools(was, draft, current)
	const tools = reconcileOrder(was.toolOrder, custom.mine, custom.theirs)
	const customTools = custom.selected
	const orderedCustom = new Set([...tools.chosen, ...customTools.keys()])
	const known = new Set(was.servers.map((server) => server.row))
	const newServerRows = new Map(
		current.servers.filter(({ row }) => !known.has(row)).map(({ name, row }) => [name, row]),
	)
	const newNames = draft.servers.filter(({ row }) => !known.has(row)).map(({ name }) => name.trim())
	const editedServers = draft.servers.map((server) => {
		const name = server.name.trim()
		const row = newServerRows.get(name)
		return row === undefined ||
			known.has(server.row) ||
			newNames.indexOf(name) !== newNames.lastIndexOf(name)
			? server
			: { ...server, row }
	})
	const rows = (servers: AgentDraft["servers"]) => servers.map(({ row }) => row)
	const serverOrder = reconcileOrder(rows(was.servers), rows(editedServers), rows(current.servers))
	const fields = FIELDS.filter(
		(field) => !sameField(draft, was, field) && !sameField(draft, current, field),
	)
	const mine = new Map(editedServers.map((server) => [server.row, server]))
	const theirs = new Map(current.servers.map((server) => [server.row, server]))
	const carried = new Map<string, ServerDraft | undefined>()
	const overlapping: Array<string> = []
	const orphaned: Array<string> = []
	for (const server of was.servers) {
		const my = mine.get(server.row)
		const their = theirs.get(server.row)
		if (my !== undefined && sameServer(my, server)) {
			carried.set(server.row, their)
		} else {
			const rebased =
				my === undefined || their === undefined ? undefined : rebaseVisibility(server, my, their)
			carried.set(
				server.row,
				rebased !== undefined && their !== undefined && sameServer(rebased.server, their)
					? their
					: (rebased?.server ?? my),
			)
			if (their === undefined) {
				if (my !== undefined) {
					orphaned.push(server.name)
				}
			} else if (
				rebased?.overlapping ||
				(rebased === undefined
					? !sameServer(their, server)
					: !same(editableServer(their), editableServer(server)) &&
						!sameServer(rebased.server, their))
			) {
				overlapping.push(`MCP server ${server.name}`)
			}
		}
	}
	for (const server of editedServers) {
		if (!known.has(server.row)) {
			const their = theirs.get(server.row)
			if (their !== undefined && !sameServer(server, their)) {
				overlapping.push(`MCP server ${server.name}`)
			}
		}
	}
	const changedDraft = (field: (typeof FIELDS)[number]): AgentDraft =>
		fields.includes(field) ? draft : current
	return {
		draft: {
			name: changedDraft("name").name,
			harness: changedDraft("harness").harness,
			savedName: changedDraft("name").savedName,
			model: changedDraft("model").model,
			modelCredential: changedDraft("model").modelCredential,
			savedModel: changedDraft("model").savedModel,
			system: changedDraft("system").system,
			description: changedDraft("description").description,
			...(metadata.metadata === undefined ? {} : { metadata: metadata.metadata }),
			servers: [
				...serverOrder.chosen.flatMap((row) => {
					const kept = known.has(row) ? carried.get(row) : (mine.get(row) ?? theirs.get(row))
					if (kept === undefined) {
						return []
					}
					return known.has(row) && !theirs.has(row)
						? serverOrder.reordered
							? [{ ...kept, row: `kept:${row}` }]
							: []
						: [kept]
				}),
				...(serverOrder.reordered
					? []
					: was.servers.flatMap((server) => {
							const kept = theirs.has(server.row) ? undefined : carried.get(server.row)
							return kept === undefined ? [] : [{ ...kept, row: `kept:${kept.row}` }]
						})),
			],
			customTools: [...orderedCustom].flatMap((key) => {
				const tool = customTools.get(key)
				return tool === undefined ? [] : [tool]
			}),
			apis: apis.tools,
			toolOrder: [...orderedCustom].map((key) => {
				const tool = customTools.get(key)
				return tool === undefined ? key : toolKey(tool.stored ?? customToolOf(tool))
			}),
		},
		overlapping: [
			...fields.flatMap((field) => (sameField(current, was, field) ? [] : [FIELD_LABELS[field]])),
			...(metadata.overlapping ? ["metadata"] : []),
			...apis.overlapping,
			...custom.overlapping,
			...(tools.conflicted ? ["tool order"] : []),
			...(serverOrder.conflicted ? ["MCP server order"] : []),
			...overlapping,
		],
		orphaned,
		conflictingToolNames: custom.conflictingNames,
	}
}
