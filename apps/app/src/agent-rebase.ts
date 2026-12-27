import { metadataEdits, metadataMap } from "./agent-draft-write.ts"
import type { ResourceMetadata } from "@checkfu/sdk/Schemas"
import type { JsonAgent } from "@checkfu/sdk/client"
import { duplicateJsonMember } from "@checkfu/authoring/json-members"
import {
	parseCustomToolSchema,
	same,
	toolKey,
	duplicates,
	exactOrTrimmed,
	serverOf,
	toolsetOf,
	customToolFieldsOf,
	draftOf,
	gitIdentityOf,
	settingKeys,
} from "./agent-draft.ts"
import type { AgentDraft, CustomToolDraft, ServerDraft } from "./agent-draft.ts"

const FIELDS = [
	"name",
	"model",
	"modelEffort",
	"system",
	"description",
	"gitIdentity",
	"repliesOnly",
	"builtins",
	...settingKeys,
] as const

const FIELD_LABELS: Record<(typeof FIELDS)[number], string> = {
	name: "name",
	model: "model",
	modelEffort: "reasoning effort",
	system: "system prompt",
	description: "description",
	gitIdentity: "commit author",
	repliesOnly: "replies-only mode",
	builtins: "workspace tool policies",
	default_model_spend_limit_micro_usd: "default model spend limit",
	turn_timeout_seconds: "turn timeout",
	stream_idle_timeout_seconds: "stream idle timeout",
	requires_action_timeout_seconds: "action timeout",
	max_identical_tool_calls: "identical tool call limit",
	max_tool_calls_per_turn: "tool call limit",
	memory_stores: "memory stores",
	handoff_tools: "handoff tools",
	skills: "skills",
	subagents: "subagents",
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

const byName = (tools: AgentDraft["apis"]) =>
	new Map((tools ?? []).map((tool) => [tool.name, tool] as const))

const rebaseOpenApi = (
	before: AgentDraft["apis"],
	mine: AgentDraft["apis"],
	latest: AgentDraft["apis"],
) => {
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
	// A tool name alone cannot identify a prefix, exclusion and exact rule. Keep these edits together.
	if (
		[base, mine, latest].some(
			(server) =>
				server.defaultIdempotent !== undefined ||
				server.overrides.some((rule) => rule.match !== undefined || rule.idempotent !== undefined),
		)
	) {
		return { server: mine, overlapping: !sameServer(latest, base) && !sameServer(latest, mine) }
	}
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
				(a.modelCredential ?? null) === (b.modelCredential ?? null) &&
				same(a.modelFallbacks ?? [], b.modelFallbacks ?? [])
			)
		case "gitIdentity":
			return same(gitIdentityOf(a), gitIdentityOf(b))
		case "modelEffort":
			return (a.modelEffort ?? null) === (b.modelEffort ?? null)
		default:
			return same(a[field], b[field])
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

const schemaValue = (text: string) => {
	const parsed = parseCustomToolSchema(text, duplicateJsonMember)
	return "error" in parsed ? text : parsed.schema
}

const customValue = (tool: CustomToolDraft) => ({
	...customToolFieldsOf(tool),
	input_schema: schemaValue(tool.schema),
})

const customDefinition = ({ description, input_schema }: ReturnType<typeof customValue>) => ({
	description,
	input_schema,
})

const equivalent = (left: CustomToolDraft, right: CustomToolDraft) =>
	same(customDefinition(customValue(left)), customDefinition(customValue(right)))

const identifyCustomTools = (
	base: ReadonlyMap<string, CustomToolDraft>,
	tools: ReadonlyArray<CustomToolDraft>,
) => {
	const identified = new Map<string, CustomToolDraft>()
	const unassigned = tools.filter((draft) => {
		const saved = draft.stored
		if (saved === undefined || !same(base.get(toolKey(saved))?.stored, saved)) {
			return true
		}
		identified.set(toolKey(saved), draft)
		return false
	})
	for (const draft of unassigned) {
		const key = toolKey(customToolFieldsOf(draft))
		identified.set(identified.has(key) ? `new:${key}` : key, draft)
	}
	const missing = [...base].filter(([key]) => !identified.has(key))
	const additions = [...identified].filter(([key]) => !base.has(key))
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
		[...identities].map(([key, tool]) => [toolKey(tool.stored ?? customToolFieldsOf(tool)), key]),
	)
	return draft.toolOrder.map((key) => aliases.get(key) ?? key)
}

const stored = (tool: CustomToolDraft | undefined) =>
	tool === undefined ? undefined : customValue(tool)

const rebaseCustomTools = (before: AgentDraft, draft: AgentDraft, latest: AgentDraft) => {
	const base = new Map(before.customTools.map((tool) => [toolKey(customToolFieldsOf(tool)), tool]))
	const mine = identifyCustomTools(base, draft.customTools)
	const theirs = identifyCustomTools(base, latest.customTools)
	const overlapping = new Set<string>()
	const names = new Set<string>()
	const conflictingNames = new Set<string>()
	const selected = new Map<string, CustomToolDraft>()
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
					...(theirDraft.stored === undefined ? {} : { stored: theirDraft.stored }),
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
		} else if (tool !== undefined && theirDraft?.stored !== undefined) {
			tool = {
				...tool,
				stored: theirDraft.stored,
				savedDescription: tool.savedDescription ?? tool.stored?.description,
			}
		}
		if (tool === undefined) {
			continue
		}
		if (
			mineDraft !== undefined &&
			tool.schema !== mineDraft.schema &&
			same(schemaValue(tool.schema), edited?.input_schema)
		) {
			tool = { ...tool, schema: mineDraft.schema }
		}
		const name = customToolFieldsOf(tool).name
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

const rows = (servers: AgentDraft["servers"]) => servers.map(({ row }) => row)

export const rebase = (base: JsonAgent, draft: AgentDraft, latest: JsonAgent): Rebased => {
	const names = draft.customTools.map((tool) => customToolFieldsOf(tool).name)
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
	const builtins = changedDraft("builtins").builtins
	return {
		draft: {
			...Object.fromEntries(
				settingKeys.flatMap((key) => {
					const value = changedDraft(key)[key]
					return value === undefined ? [] : [[key, value] as const]
				}),
			),
			name: changedDraft("name").name,
			repliesOnly: changedDraft("repliesOnly").repliesOnly,
			savedName: changedDraft("name").savedName,
			model: changedDraft("model").model,
			modelEffort: changedDraft("modelEffort").modelEffort,
			modelCredential: changedDraft("model").modelCredential,
			modelFallbacks: changedDraft("model").modelFallbacks,
			savedModel: changedDraft("model").savedModel,
			system: changedDraft("system").system,
			description: changedDraft("description").description,
			gitIdentity: changedDraft("gitIdentity").gitIdentity,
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
			...(builtins === undefined ? {} : { builtins }),
			...(current.otherTools === undefined ? {} : { otherTools: current.otherTools }),
			toolOrder: [...orderedCustom].map((key) => {
				const tool = customTools.get(key)
				return tool === undefined ? key : toolKey(tool.stored ?? customToolFieldsOf(tool))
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
