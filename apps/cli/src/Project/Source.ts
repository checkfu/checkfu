import { requestSchemaMessage } from "@checkfu/sdk/RequestFields"
import {
	CreateAgentBody,
	CreateAutomationBody,
	CreateEnvironmentBody,
	CreateMemoryStoreBody,
	CreateVaultBody,
	CreateWebhookBody,
} from "@checkfu/sdk/Api"
import { parseChannelDefinition } from "@checkfu/authoring/channel"
import type { ChannelDefinition } from "@checkfu/authoring/channel"
import { fillProjectProse, parseProjectDocument } from "@checkfu/authoring/document"
import { projectLockfileName } from "@checkfu/authoring/lockfile"
import { maxProjectSourceBytes, projectKinds } from "@checkfu/authoring/project"
import type { ProjectKind, ResourceKind } from "@checkfu/authoring/project"
import {
	automationScheduleProblem,
	DEFAULT_GRAPH,
	encodeGraph,
	graphProblems,
	scheduleFromPublic,
} from "@checkfu/domain/Automation"
import { AgentId, AutomationId, VaultId } from "@checkfu/sdk/Schemas"
import { parsePublicHttpsWebhookUrl } from "@checkfu/sdk/WebhookUrl"
import type { AutomationNode } from "@checkfu/sdk/Schemas"
import {
	looksLikeProjectPath as looksLikePath,
	projectNodeAgentReference,
	projectSchemas,
	ProjectBudget,
	projectSourceExtension as sourceExtension,
} from "@checkfu/authoring/schemas"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Path from "effect/Path"
import * as Schema from "effect/Schema"
import * as YAML from "yaml"
import { usageError } from "../Errors.ts"
import { resolveTextOrFile } from "../Input.ts"
import { isJsonArray, isJsonObject } from "./Json.ts"

export const directories = {
	agent: "agents",
	environment: "environments",
	memory_store: "memory_stores",
	vault: "vaults",
	automation: "automations",
	webhook: "webhooks",
	budget: "budgets",
	channel: "channels",
} as const satisfies Readonly<Record<ProjectKind, string>>
const markdownExtension = /\.(?:md|markdown)$/iu

interface Source {
	readonly key: string
	readonly kind: ProjectKind
	readonly body: Schema.JsonObject
}

export type Definition =
	| { readonly kind: "memory_store"; readonly body: typeof CreateMemoryStoreBody.Type }
	| { readonly kind: "vault"; readonly body: CreateVaultBody }
	| { readonly kind: "agent"; readonly body: CreateAgentBody }
	| { readonly kind: "environment"; readonly body: CreateEnvironmentBody }
	| { readonly kind: "automation"; readonly body: CreateAutomationBody }
	| { readonly kind: "webhook"; readonly body: CreateWebhookBody }
	| { readonly kind: "budget"; readonly body: typeof ProjectBudget.Type }

export const decodeDefinition = (kind: ResourceKind, body: unknown, label: string) => {
	switch (kind) {
		case "agent":
			return decode(CreateAgentBody, body, label).pipe(
				Effect.map((body): Definition => ({ kind, body })),
			)
		case "environment":
			return decode(CreateEnvironmentBody, body, label).pipe(
				Effect.map((body): Definition => ({ kind, body })),
			)
		case "memory_store":
			return decode(CreateMemoryStoreBody, body, label).pipe(
				Effect.map((body): Definition => ({ kind, body })),
			)
		case "vault":
			return decode(CreateVaultBody, body, label).pipe(
				Effect.map((body): Definition => ({ kind, body })),
			)
		case "webhook":
			return decode(CreateWebhookBody, body, label).pipe(
				Effect.flatMap((body) =>
					parsePublicHttpsWebhookUrl(body.url) === null
						? Effect.fail(
								usageError(
									`${label}: url must be a public HTTPS URL without embedded credentials or fragments.`,
								),
							)
						: Effect.succeed<Definition>({ kind, body }),
				),
			)
		case "budget":
			return decode(ProjectBudget, body, label).pipe(
				Effect.map((body): Definition => ({ kind, body })),
			)
		case "automation":
			return decode(CreateAutomationBody, body, label).pipe(
				Effect.flatMap((body) => {
					const graph =
						body.start === undefined || body.nodes === undefined
							? undefined
							: {
									start: body.start,
									nodes: body.nodes,
									...(body.connections === undefined ? {} : { connections: body.connections }),
								}
					const startingText = body.initial_events
						?.flatMap(({ content }) => content)
						.map(({ text }) => text)
						.join("\n")
					const scheduleProblem = automationScheduleProblem(
						scheduleFromPublic(body.schedule ?? null),
						graph === undefined ? undefined : encodeGraph(graph),
					)
					const nodeProblems = graphProblems(graph ?? DEFAULT_GRAPH, startingText, {
						agent_id: body.agent === undefined ? null : "named",
						environment_id: body.environment_id ?? null,
					})
					const problems = [
						...nodeProblems,
						...(nodeProblems.some((problem) => problem.includes("choose an Environment"))
							? [
									'An Environment is a file of its own, such as environments/cloud.yaml with the line "name: Cloud". Name it here as environment_id: ../environments/cloud.yaml.',
								]
							: []),
						...(scheduleProblem === null ? [] : [scheduleProblem]),
					]
					return problems.length === 0
						? Effect.succeed<Definition>({ kind, body })
						: Effect.fail(usageError(problems.map((problem) => `${label}: ${problem}`).join("\n")))
				}),
			)
	}
}

const decode = <S extends Schema.Codec<unknown, unknown, never, unknown>>(
	schema: S,
	value: unknown,
	label: string,
) =>
	Schema.decodeUnknownEffect(schema)(value, { onExcessProperty: "error" }).pipe(
		Effect.mapError((error) => usageError(`${label}: ${requestSchemaMessage(error)}`)),
	)

const withSourceError = <A>(label: string, read: () => A) =>
	Effect.try({
		try: read,
		catch: (error) =>
			usageError(
				`${label}: ${
					Schema.isSchemaError(error)
						? requestSchemaMessage(error)
						: error instanceof Error
							? error.message
							: String(error)
				}`,
			),
	})

type SourceSelection = "discovered" | "explicit" | "defer-untyped"

const wrongKind = (
	key: string,
	expected: ProjectKind,
	found: ProjectKind,
	referencedBy: string | undefined,
) =>
	usageError(
		referencedBy === undefined
			? `${key}: expected type ${expected}, found ${found}.`
			: `${referencedBy} must name a file of type ${expected}, but ${key} is of type ${found}.`,
	)

const kindOfFolder = (folder: string) => projectKinds.find((kind) => directories[kind] === folder)

export const readSource = (
	file: string,
	key: string,
	selection: SourceSelection,
	expected?: ProjectKind,
	referencedBy?: string,
) =>
	Effect.gen(function* () {
		const path = yield* Path.Path
		const named = selection !== "discovered"
		const markdown = markdownExtension.test(file)
		const filename = path.basename(file, path.extname(file)).toLowerCase()
		const located =
			kindOfFolder(path.basename(path.dirname(file))) ??
			projectKinds.find(
				(kind) => filename === kind || new RegExp(`^${kind}[-_.].+`, "u").test(filename),
			) ??
			key
				.split("/")
				.slice(0, -1)
				.reverse()
				.map(kindOfFolder)
				.find((kind) => kind !== undefined)
		if (!sourceExtension.test(file)) {
			return yield* usageError(
				`${key}: expected a .yaml, .yml, .json, .md or .markdown resource file.`,
			)
		}
		const read = yield* Effect.result(resolveTextOrFile(`@${file}`, maxProjectSourceBytes))
		if (read._tag === "Failure") {
			if (named || located !== undefined) {
				return yield* read.failure
			}
			return undefined
		}
		const parsed = yield* Effect.result(
			withSourceError(key, () =>
				parseProjectDocument(read.success, markdown ? "markdown" : "mapping"),
			),
		)
		if (parsed._tag === "Failure") {
			if (named || located !== undefined) {
				return yield* parsed.failure
			}
			if (!markdown) {
				const type = YAML.parseDocument(read.success, {
					logLevel: "silent",
					prettyErrors: false,
				}).get("type")
				if (projectKinds.some((kind) => kind === type)) {
					return yield* parsed.failure
				}
			}
			return undefined
		}
		const { type, body, prose, hasFrontmatter, isJsonSchema } = parsed.success
		if (isJsonSchema) {
			if (named) {
				return yield* usageError(`${key}: expected a resource definition, found a JSON Schema.`)
			}
			return undefined
		}
		if (markdown && !hasFrontmatter && !named) {
			return undefined
		}
		const declared = projectKinds.find((kind) => kind === type)
		if (declared === undefined && type !== undefined) {
			if (named || located !== undefined) {
				return yield* usageError(`${key}: supported resource types are ${projectKinds.join(", ")}.`)
			}
			return undefined
		}
		const kind =
			declared ??
			expected ??
			located ??
			(selection === "explicit" && markdown ? "agent" : undefined)
		if (kind === undefined) {
			if (selection !== "explicit") {
				return undefined
			}
			return yield* usageError(`${key}: set type or place the file in a resource directory.`)
		}
		if (expected !== undefined && kind !== expected) {
			return yield* wrongKind(key, expected, kind, referencedBy)
		}
		if (markdown && !hasFrontmatter) {
			return yield* usageError(
				`${key}: a Markdown resource starts with a --- line, its fields such as name, and another --- line. The text comes after them.`,
			)
		}
		const field =
			kind === "agent" ? "system" : kind === "automation" ? "initial_events" : "description"
		if ((kind === "vault" || kind === "budget" || kind === "channel") && prose.trim().length > 0) {
			return yield* usageError(`${key}: put the ${kind} configuration in its frontmatter.`)
		}
		const filled = yield* withSourceError(key, () => fillProjectProse(body, prose, field))
		return { key, kind, body: filled } satisfies Source
	})

/** A file that discovery left out although it may be a resource. Without a body, it could not be read. */
export interface SkippedSource {
	readonly key: string
	readonly body: Schema.JsonObject | undefined
	/** A Skill may hold files of any form, so only --prune looks at them. */
	readonly inSkill: boolean
}

const skillFile = "SKILL.md"

const skippedSource = (file: string, key: string, inSkill: boolean) =>
	Effect.gen(function* () {
		const path = yield* Path.Path
		if (path.basename(file) === skillFile) {
			return undefined
		}
		const markdown = markdownExtension.test(file)
		const parsed = yield* Effect.result(
			Effect.flatMap(resolveTextOrFile(`@${file}`, maxProjectSourceBytes), (text) =>
				withSourceError(key, () => parseProjectDocument(text, markdown ? "markdown" : "mapping")),
			),
		)
		if (parsed._tag === "Failure") {
			return { key, body: undefined, inSkill } satisfies SkippedSource
		}
		const { body, hasFrontmatter, isJsonSchema } = parsed.success
		return isJsonSchema || (markdown && !hasFrontmatter)
			? undefined
			: ({ key, body, inSkill } satisfies SkippedSource)
	})

/** The fields that together tell a kind. A lone name also fits other files, so those kinds allow no foreign field. */
const tellingFields = {
	agent: [["name", "model"]],
	environment: [["name"]],
	memory_store: [["name"]],
	vault: [["display_name"]],
	automation: [
		["name", "nodes"],
		["name", "initial_events"],
		["name", "agent"],
	],
	webhook: [["url", "event_types"]],
	budget: [["name", "hard_limit"]],
	channel: [["channel", "token_env"]],
} as const satisfies Readonly<Record<ProjectKind, ReadonlyArray<ReadonlyArray<string>>>>

const knownFields: Partial<Record<ProjectKind, ReadonlySet<string>>> = {
	environment: new Set(Object.keys(CreateEnvironmentBody.fields)),
	memory_store: new Set(Object.keys(CreateMemoryStoreBody.fields)),
	vault: new Set(Object.keys(CreateVaultBody.fields)),
}

const looksLikeKind = (kind: ProjectKind, body: Schema.JsonObject) =>
	tellingFields[kind].some((fields) => fields.every((field) => Object.hasOwn(body, field))) &&
	Object.keys(body).every((field) => knownFields[kind]?.has(field) ?? true)

const folderStem = (name: string) =>
	name
		.toLowerCase()
		.replaceAll(/[^a-z]/gu, "")
		.replace(/s$/u, "")
const folderStems = new Set(projectKinds.map(folderStem))
const keyFolder = (key: string) => key.split("/").at(-2) ?? ""
const keyFile = (key: string) => key.split("/").at(-1)

/** Whether a skipped file was probably meant as a resource: by its folder's name, or by its fields. */
export const probablyResource = ({ key, body, inSkill }: SkippedSource) =>
	!inSkill &&
	(folderStems.has(folderStem(keyFolder(key))) ||
		(body !== undefined &&
			projectKinds.some(
				(kind) => kind !== "environment" && kind !== "memory_store" && looksLikeKind(kind, body),
			)))

/** The skipped files that may be the tracked file that is missing, moved: those of its name, or else those that fit its kind. */
export const movedCandidates = (
	skipped: ReadonlyArray<SkippedSource>,
	missing: string,
	kind: ProjectKind,
) => {
	const sameName = skipped.filter(({ key }) => keyFile(key) === keyFile(missing))
	return sameName.length > 0
		? sameName
		: skipped.filter(({ body }) => body !== undefined && looksLikeKind(kind, body))
}

export const fileType = (file: string) =>
	Effect.flatMap(FileSystem.FileSystem, (fs) =>
		fs.lstat(file).pipe(
			Effect.map((info) => info.type),
			Effect.catch((error) =>
				error.reason._tag === "NotFound"
					? Effect.undefined
					: Effect.fail(usageError(`Could not inspect ${file}: ${error.message}`)),
			),
		),
	)

const skippedDirectory = (name: string) =>
	name.startsWith(".") || name === "node_modules" || name === "evals"

interface DiscoveredFile {
	readonly file: string
	/** The file lies in a Skill's folder and belongs to the Skill, so apply does not read it as a resource. */
	readonly inSkill: boolean
}

function* discover(
	directory: string,
	lockFile: string,
	inSkill: boolean,
): Effect.fn.Return<
	ReadonlyArray<DiscoveredFile>,
	ReturnType<typeof usageError>,
	FileSystem.FileSystem | Path.Path
> {
	const fs = yield* FileSystem.FileSystem
	const path = yield* Path.Path
	const entries = yield* fs
		.readDirectoryEntries(directory)
		.pipe(Effect.mapError((error) => usageError(`Could not read ${directory}: ${error.message}`)))
	const files: Array<DiscoveredFile> = []
	for (const { name, type } of [...entries].sort((left, right) =>
		left.name.localeCompare(right.name),
	)) {
		if (skippedDirectory(name) || name === projectLockfileName) {
			continue
		}
		const file = path.join(directory, name)
		const entryType = type === "Unknown" ? yield* fileType(file) : type
		if (entryType === "Directory") {
			if ((yield* fileType(path.join(file, projectLockfileName))) === undefined) {
				const skill = inSkill || (yield* fileType(path.join(file, skillFile))) !== undefined
				files.push(...(yield* Effect.gen(() => discover(file, lockFile, skill))))
			}
		} else if (entryType === "File" && file !== lockFile && sourceExtension.test(name)) {
			files.push({ file, inSkill })
		}
	}
	return files
}

type ReferenceField = "agent" | "environment_id" | "vault_ids" | "resources"

interface RootReference {
	readonly field: ReferenceField
	readonly kind: "agent" | "environment" | "vault" | "memory_store"
	readonly target: string
	readonly object: Schema.JsonObject | undefined
	readonly index?: number
}

interface NodeAgentReference {
	readonly field: "node_agent"
	readonly kind: "agent"
	readonly target: string
	readonly node: string
	readonly version?: number
}

type NodeResourceReference = {
	readonly field: "node_resource"
	readonly target: string
	readonly node: string
	/** Where in the step the ID stands: the step itself, an each step's action, or a parallel branch. */
	readonly within: readonly [] | readonly ["do"] | readonly ["branches", string]
} & (
	| { readonly kind: "agent"; readonly key: "agent_id" }
	| { readonly kind: "automation"; readonly key: "automation_id" }
	| { readonly kind: "memory_store"; readonly key: "memory_store_id" }
	| { readonly kind: "environment"; readonly key: "environment_id" }
	| { readonly kind: "memory_store"; readonly key: "resources"; readonly index: number }
	| { readonly kind: "vault"; readonly key: "vault_ids"; readonly index: number }
)

type WebhookFilterReference = {
	readonly field: "filters"
	readonly target: string
	readonly index: number
} & (
	| { readonly kind: "agent"; readonly key: "agent_ids" }
	| { readonly kind: "automation"; readonly key: "automation_ids" }
)

interface BudgetScopeReference {
	readonly field: "scope_resource_id"
	readonly kind: "agent"
	readonly target: string
}

interface SubagentReference {
	readonly field: "subagent"
	readonly kind: "agent"
	readonly target: string
	readonly index: number
}

interface AgentMemoryStoreReference {
	readonly field: "memory_stores"
	readonly kind: "memory_store"
	readonly target: string
	readonly index: number
}

type Reference =
	| RootReference
	| NodeAgentReference
	| NodeResourceReference
	| WebhookFilterReference
	| BudgetScopeReference
	| SubagentReference
	| AgentMemoryStoreReference

const webhookFilters = [
	{ key: "agent_ids", kind: "agent" },
	{ key: "automation_ids", kind: "automation" },
] as const

const resourceFile = (value: Schema.Json | undefined): value is string =>
	typeof value === "string" && !value.includes("{{") && looksLikePath(value)

const listedSubagents = (body: Schema.JsonObject): Schema.JsonArray => {
	const { subagents } = body
	return isJsonObject(subagents) && isJsonArray(subagents.agents) ? subagents.agents : []
}

const subagentReferences = (body: Schema.JsonObject): ReadonlyArray<SubagentReference> =>
	listedSubagents(body).flatMap((entry, index) =>
		isJsonObject(entry) && typeof entry.agent_id === "string" && looksLikePath(entry.agent_id)
			? [{ field: "subagent", kind: "agent", target: entry.agent_id, index }]
			: [],
	)

const mountedStores = (body: Schema.JsonObject): Schema.JsonArray =>
	isJsonArray(body.memory_stores) ? body.memory_stores : []

const agentMemoryStoreReferences = (
	body: Schema.JsonObject,
): ReadonlyArray<AgentMemoryStoreReference> =>
	mountedStores(body).flatMap((mount, index) =>
		isJsonObject(mount) && resourceFile(mount.memory_store_id)
			? [{ field: "memory_stores", kind: "memory_store", target: mount.memory_store_id, index }]
			: [],
	)

const withField = (object: Schema.JsonObject, field: string, value: Schema.Json) =>
	Object.fromEntries([...Object.entries(object), [field, value]])

const withFieldAt = (
	object: Schema.JsonObject,
	[field = "", ...rest]: ReadonlyArray<string>,
	value: Schema.Json,
): Schema.JsonObject => {
	const inner = object[field]
	if (isJsonArray(inner)) {
		const index = Number(rest[0])
		const item = inner[index]
		return withField(
			object,
			field,
			inner.with(
				index,
				rest.length > 1 && isJsonObject(item) ? withFieldAt(item, rest.slice(1), value) : value,
			),
		)
	}
	return withField(
		object,
		field,
		rest.length > 0 && isJsonObject(inner) ? withFieldAt(inner, rest, value) : value,
	)
}

const stepPath = (reference: NodeResourceReference): ReadonlyArray<string> =>
	reference.key === "resources"
		? ["resources", String(reference.index), "memory_store_id"]
		: reference.key === "vault_ids"
			? [reference.key, String(reference.index)]
			: [reference.key]

/** The body with an ID in place of each subagent and memory store named by its file, so it decodes before those exist. */
export const withPendingAgentReferences = (body: Schema.JsonObject): Schema.JsonObject => {
	const stores = new Set(agentMemoryStoreReferences(body).map(({ index }) => index))
	const mounted =
		stores.size === 0
			? body
			: withField(
					body,
					"memory_stores",
					mountedStores(body).map((mount, index) =>
						isJsonObject(mount) && stores.has(index)
							? withField(mount, "memory_store_id", `memstore_pending_${index}`)
							: mount,
					),
				)
	const pending = new Set(subagentReferences(body).map(({ index }) => index))
	if (pending.size === 0 || !isJsonObject(body.subagents)) {
		return mounted
	}
	const agents = listedSubagents(body).map((entry, index) =>
		isJsonObject(entry) && pending.has(index)
			? withField(entry, "agent_id", `agent_pending_${index}`)
			: entry,
	)
	return withField(mounted, "subagents", withField(body.subagents, "agents", agents))
}

const memoryFiles = (resources: Schema.Json | undefined) =>
	(isJsonArray(resources) ? resources : []).flatMap((mount, index) =>
		isJsonObject(mount) && mount.type === "memory_store" && resourceFile(mount.memory_store_id)
			? [{ target: mount.memory_store_id, index, object: mount }]
			: [],
	)

const stepResources = (
	node: string,
	within: NodeResourceReference["within"],
	action: Schema.Json | undefined,
): ReadonlyArray<NodeResourceReference> => {
	if (!isJsonObject(action)) {
		return []
	}
	const at = { field: "node_resource", node, within } as const
	const { type, memory_store_id, agent_id, automation_id, environment_id, vault_ids } = action
	if (type === "agent" || type === "batch") {
		return [
			...memoryFiles(type === "agent" ? action.resources : undefined).map(
				({ target, index }) =>
					({ ...at, kind: "memory_store", key: "resources", target, index }) as const,
			),
			...(resourceFile(environment_id)
				? [{ ...at, kind: "environment", key: "environment_id", target: environment_id } as const]
				: []),
			...(isJsonArray(vault_ids) ? vault_ids : []).flatMap((target, index) =>
				resourceFile(target)
					? [{ ...at, kind: "vault", key: "vault_ids", index, target } as const]
					: [],
			),
		]
	}
	if (type === "consolidate") {
		return [
			...(resourceFile(agent_id)
				? [{ ...at, kind: "agent", key: "agent_id", target: agent_id } as const]
				: []),
			...(resourceFile(memory_store_id)
				? [
						{
							...at,
							kind: "memory_store",
							key: "memory_store_id",
							target: memory_store_id,
						} as const,
					]
				: []),
		]
	}
	if (type === "memory" && resourceFile(memory_store_id)) {
		return [{ ...at, kind: "memory_store", key: "memory_store_id", target: memory_store_id }]
	}
	if (type === "sessions" && resourceFile(agent_id)) {
		return [{ ...at, kind: "agent", key: "agent_id", target: agent_id }]
	}
	return (type === "run" || within[0] === "branches") && resourceFile(automation_id)
		? [{ ...at, kind: "automation", key: "automation_id", target: automation_id }]
		: []
}

const referencesFor = (source: Source) =>
	Effect.gen(function* () {
		if (source.kind === "agent") {
			return [...subagentReferences(source.body), ...agentMemoryStoreReferences(source.body)]
		}
		const references: Array<Reference> = []
		if (source.kind === "webhook" && isJsonObject(source.body.filters)) {
			for (const { key, kind } of webhookFilters) {
				const ids = source.body.filters[key]
				for (const [index, target] of (isJsonArray(ids) ? ids : []).entries()) {
					if (resourceFile(target)) {
						references.push(
							kind === "agent"
								? { field: "filters", kind, key: "agent_ids", index, target }
								: { field: "filters", kind, key: "automation_ids", index, target },
						)
					}
				}
			}
		}
		if (source.kind === "budget" && resourceFile(source.body.scope_resource_id)) {
			references.push({
				field: "scope_resource_id",
				kind: "agent",
				target: source.body.scope_resource_id,
			})
		}
		if (source.kind !== "automation") {
			return references
		}
		const { environment_id } = source.body
		if (source.body.agent !== undefined) {
			const agent = yield* decode(
				projectSchemas.automation.fields.agent.schema,
				source.body.agent,
				`${source.key} agent`,
			)
			const agentPath = typeof agent === "string" ? agent : "path" in agent ? agent.path : agent.id
			if ((typeof agent !== "string" && "path" in agent) || looksLikePath(agentPath)) {
				references.push({
					field: "agent",
					kind: "agent",
					target: agentPath,
					object: typeof agent === "string" ? undefined : agent,
				})
			}
		}
		if (typeof environment_id === "string" && looksLikePath(environment_id)) {
			references.push({
				field: "environment_id",
				kind: "environment",
				target: environment_id,
				object: undefined,
			})
		}
		if (isJsonArray(source.body.vault_ids)) {
			for (const [index, id] of source.body.vault_ids.entries()) {
				if (typeof id === "string" && looksLikePath(id)) {
					references.push({
						field: "vault_ids",
						kind: "vault",
						target: id,
						index,
						object: undefined,
					})
				}
			}
		}
		for (const mount of memoryFiles(source.body.resources)) {
			references.push({ field: "resources", kind: "memory_store", ...mount })
		}
		if (isJsonObject(source.body.nodes)) {
			for (const [node, spec] of Object.entries(source.body.nodes)) {
				if (!isJsonObject(spec)) {
					continue
				}
				const inEach = spec.type === "each" && isJsonObject(spec.do)
				references.push(
					...stepResources(node, inEach ? ["do"] : [], inEach ? spec.do : spec),
					...(spec.type === "parallel" && isJsonObject(spec.branches)
						? Object.entries(spec.branches).flatMap(([branch, child]) =>
								stepResources(node, ["branches", branch], child),
							)
						: []),
				)
				if ((spec.type !== "agent" && spec.type !== "batch") || spec.agent === undefined) {
					continue
				}
				const agent = yield* decode(
					projectNodeAgentReference,
					spec.agent,
					`${source.key} nodes.${node}.agent`,
				)
				if (typeof agent === "string") {
					references.push({ field: "node_agent", kind: "agent", node, target: agent })
				} else if ("path" in agent) {
					const { path: target, version } = agent
					references.push({
						field: "node_agent",
						kind: "agent",
						node,
						target,
						...(version === undefined ? {} : { version }),
					})
				}
			}
		}
		return references
	})

export interface ProjectResource {
	readonly key: string
	readonly definition: Definition
	readonly document: Schema.JsonObject
	readonly references: ReadonlyArray<Reference>
}

export interface ProjectChannel {
	readonly key: string
	readonly definition: ChannelDefinition
	readonly document: Schema.JsonObject
	/** Project files the channel names, by the field that names them. */
	readonly references: ReadonlyArray<{
		readonly field: "agent" | "environment"
		readonly target: string
	}>
}

const pin = (field: string, version: number | undefined) =>
	version === undefined ? undefined : { field, version }

/** The Agent version a reference pins, and the field that pins it. */
export const pinnedVersion = ({ definition }: ProjectResource, reference: Reference) => {
	if (reference.field === "node_agent") {
		return pin(`nodes.${reference.node}.agent`, reference.version)
	}
	if (reference.field === "subagent" && definition.kind === "agent") {
		return pin(
			`subagents.agents[${reference.index}]`,
			definition.body.subagents?.agents?.[reference.index]?.version,
		)
	}
	if (reference.field === "agent" && definition.kind === "automation") {
		const { agent } = definition.body
		return pin("agent", typeof agent === "object" ? agent.version : undefined)
	}
	return undefined
}

export interface AppliedReference {
	readonly id: string
	readonly version?: number
}

const referencedId = (
	{ key }: Exclude<NodeResourceReference, { readonly key: "vault_ids" | "resources" }>,
	id: string,
) => {
	switch (key) {
		case "automation_id":
			return { automation_id: AutomationId.make(id) }
		case "agent_id":
			return { agent_id: id }
		case "environment_id":
			return { environment_id: id }
		case "memory_store_id":
			return { memory_store_id: id }
	}
}

const withMemoryStoreId = <Mount extends { readonly type: string }>(
	resources: ReadonlyArray<Mount> | undefined,
	index: number | undefined,
	id: string,
) =>
	(resources ?? []).map((mount, i) =>
		i === index && mount.type === "memory_store" ? { ...mount, memory_store_id: id } : mount,
	)

const withStepId = (
	node: AutomationNode,
	reference: NodeResourceReference,
	id: string,
): AutomationNode => {
	if (reference.key === "resources") {
		return node.type === "agent"
			? { ...node, resources: withMemoryStoreId(node.resources, reference.index, id) }
			: node
	}
	if (reference.key === "vault_ids") {
		return node.type === "agent"
			? { ...node, vault_ids: node.vault_ids?.with(reference.index, VaultId.make(id)) ?? [] }
			: node
	}
	const field = referencedId(reference, id)
	if (node.type === "each") {
		return { ...node, do: { ...node.do, ...field } }
	}
	if (node.type === "parallel") {
		const branches = Object.entries(node.branches).map(
			([name, branch]) =>
				[
					name,
					name === reference.within[1] && !("start" in branch) ? { ...branch, ...field } : branch,
				] as const,
		)
		return { ...node, branches: Object.fromEntries(branches) }
	}
	return { ...node, ...field }
}

export const withReferenceIds = (
	resource: ProjectResource,
	lookup: (reference: Reference) => AppliedReference | undefined,
): Definition => {
	const { definition, references } = resource
	if (definition.kind === "webhook") {
		const filters = { ...definition.body.filters }
		for (const reference of references) {
			const id = lookup(reference)?.id
			if (id === undefined || reference.field !== "filters") {
				continue
			}
			if (reference.key === "agent_ids") {
				filters.agent_ids = filters.agent_ids?.with(reference.index, AgentId.make(id)) ?? []
			} else {
				filters.automation_ids =
					filters.automation_ids?.with(reference.index, AutomationId.make(id)) ?? []
			}
		}
		return references.length === 0
			? definition
			: { kind: "webhook", body: { ...definition.body, filters } }
	}
	if (definition.kind === "budget") {
		const [scope] = references
		const id = scope === undefined ? undefined : lookup(scope)?.id
		return id === undefined
			? definition
			: { kind: "budget", body: { ...definition.body, scope_resource_id: id } }
	}
	if (definition.kind === "agent") {
		const { subagents, memory_stores } = definition.body
		const agents = subagents?.agents
		const pinned = new Map(
			references.flatMap((reference) => {
				const matched = reference.field === "subagent" ? lookup(reference) : undefined
				return reference.field === "subagent" && matched !== undefined
					? [[reference.index, matched] as const]
					: []
			}),
		)
		const stores = new Map(
			references.flatMap((reference) => {
				const matched = reference.field === "memory_stores" ? lookup(reference) : undefined
				return reference.field === "memory_stores" && matched !== undefined
					? [[reference.index, matched.id] as const]
					: []
			}),
		)
		return {
			kind: "agent",
			body: {
				...definition.body,
				...(subagents === undefined || subagents === null || agents === undefined
					? {}
					: {
							subagents: {
								...subagents,
								agents: agents.map((listed, index) => {
									const matched = pinned.get(index)
									return matched === undefined
										? listed
										: {
												...(matched.version === undefined ? {} : { version: matched.version }),
												...listed,
												agent_id: matched.id,
											}
								}),
							},
						}),
				...(memory_stores === undefined
					? {}
					: {
							memory_stores: memory_stores.map((mount, index) => {
								const id = stores.get(index)
								return id === undefined || mount.type !== "memory_store"
									? mount
									: { ...mount, memory_store_id: id }
							}),
						}),
			},
		}
	}
	if (definition.kind !== "automation") {
		return definition
	}
	const body = { ...definition.body }
	for (const reference of references) {
		const matched = lookup(reference)
		if (matched === undefined) {
			continue
		}
		if (reference.field === "node_agent") {
			const node = body.nodes?.[reference.node]
			const version = reference.version ?? matched.version
			if ((node?.type === "agent" || node?.type === "batch") && version !== undefined) {
				body.nodes = {
					...body.nodes,
					[reference.node]: { ...node, agent: { type: "agent", id: matched.id, version } },
				}
			}
		} else if (reference.field === "node_resource") {
			const node = body.nodes?.[reference.node]
			if (node !== undefined) {
				body.nodes = { ...body.nodes, [reference.node]: withStepId(node, reference, matched.id) }
			}
		} else if (reference.field === "subagent" || reference.field === "memory_stores") {
			continue
		} else if (reference.field === "environment_id") {
			body.environment_id = matched.id
		} else if (reference.field === "vault_ids") {
			body.vault_ids =
				body.vault_ids?.map((id, index) =>
					index === reference.index ? VaultId.make(matched.id) : id,
				) ?? []
		} else if (reference.field === "resources") {
			body.resources = withMemoryStoreId(body.resources, reference.index, matched.id)
		} else {
			if (typeof body.agent === "object" && body.agent.profile !== undefined) {
				body.agent = { ...body.agent, id: matched.id }
				continue
			}
			const explicitVersion = typeof body.agent === "string" ? undefined : body.agent?.version
			const version = explicitVersion ?? matched.version
			body.agent = version === undefined ? matched.id : { type: "agent", id: matched.id, version }
		}
	}
	return { kind: "automation", body }
}

const projectRelative = (path: Path.Path, root: string, file: string) => {
	const relative = path.relative(root, file).split(path.sep).join("/")
	return relative === ".." ||
		relative.startsWith("../") ||
		relative.includes("\\") ||
		path.isAbsolute(relative)
		? undefined
		: relative
}

export const loadProject = (
	root: string,
	lockFile: string,
	paths: ReadonlyArray<string>,
	tracked: ReadonlyMap<string, ProjectKind | undefined>,
	prune: boolean,
) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem
		const path = yield* Path.Path
		const resources = new Map<string, ProjectResource>()
		const channels = new Map<string, ProjectChannel>()
		const missing = new Set<string>()
		const skipped: Array<SkippedSource> = []
		const rootPath = yield* fs
			.realPath(root)
			.pipe(
				Effect.mapError((error) =>
					usageError(`Could not resolve project root ${root}: ${error.message}`),
				),
			)
		const keyOf = (file: string) => {
			const relative = projectRelative(path, root, file)
			return relative === undefined ? undefined : `./${relative}`
		}

		// A macOS /var path and process.cwd()'s /private/var path can name the same
		// project root. Normalize only that root prefix; interior symlinks still fail checkPath.
		const resolveInput = Effect.fnUntraced(function* (input: string) {
			const file = path.resolve(input)
			if (projectRelative(path, root, file) !== undefined) {
				return file
			}
			let ancestor = file
			for (;;) {
				const resolved = yield* fs.realPath(ancestor).pipe(Effect.orElseSucceed(() => undefined))
				if (resolved === rootPath) {
					return path.resolve(root, path.relative(ancestor, file))
				}
				const parent = path.dirname(ancestor)
				if (parent === ancestor) {
					return file
				}
				ancestor = parent
			}
		})

		const checkPath = Effect.fnUntraced(function* (file: string) {
			let ancestor = file
			for (;;) {
				const relative = projectRelative(path, root, ancestor)
				if (relative === undefined) {
					return yield* usageError(
						`${file} is outside the project at ${root}. To apply another project, run checkfu apply from its folder.`,
					)
				}
				const resolved = yield* fs
					.realPath(ancestor)
					.pipe(
						Effect.catch((error) =>
							error.reason._tag === "NotFound"
								? Effect.undefined
								: Effect.fail(usageError(`Could not resolve ${ancestor}: ${error.message}`)),
						),
					)
				if (resolved !== undefined) {
					const spelling = projectRelative(path, rootPath, resolved)
					if (resolved !== path.resolve(rootPath, relative)) {
						for (
							let component = ancestor;
							component !== root;
							component = path.dirname(component)
						) {
							if (spelling === undefined || (yield* fileType(component)) === "SymbolicLink") {
								return yield* usageError(
									`${file}: resource paths must stay inside the project without passing through a symbolic link.`,
								)
							}
						}
					}
					return path.resolve(root, spelling ?? relative, path.relative(ancestor, file))
				}
				if (ancestor === root || (yield* fileType(ancestor)) === "SymbolicLink") {
					return yield* usageError(
						`${file}: could not resolve the resource path inside the project.`,
					)
				}
				ancestor = path.dirname(ancestor)
			}
		})
		const physicalLock = yield* checkPath(lockFile)
		const tracking = yield* Effect.cached(
			Effect.gen(function* () {
				const spellings = new Map<string, string>()
				const aliases = new Map<string, string>()
				for (const lockKey of tracked.keys()) {
					const file = path.resolve(root, lockKey)
					// Unavailable sources outside the selection do not affect this apply.
					const canonical = yield* checkPath(file).pipe(Effect.orElseSucceed(() => file))
					spellings.set(file, canonical)
					if (canonical !== file) {
						aliases.set(canonical, lockKey)
					}
				}
				return { spellings, aliases }
			}),
		)
		const checkTrackedSpelling = Effect.fnUntraced(function* (file: string, key: string) {
			const lockKey = (yield* tracking).aliases.get(file)
			if (lockKey !== undefined) {
				return yield* usageError(
					`${lockKey}: the file is spelled ${key} on disk. Resolve the path in the lock before applying.`,
				)
			}
		})
		const checkBoundary = Effect.fnUntraced(function* (file: string, directory: boolean) {
			let parent = directory ? file : path.dirname(file)
			while (parent !== root) {
				const boundary = path.join(parent, projectLockfileName)
				if ((yield* fileType(boundary)) !== undefined) {
					return yield* usageError(
						`${file}: this path belongs to a nested project. Run apply there or use --lock-file ${JSON.stringify(path.join(parent, path.basename(lockFile)))}.`,
					)
				}
				parent = path.dirname(parent)
			}
		})

		const loading = new Set<string>()
		const load = Effect.fnUntraced(function* (
			file: string,
			selection: SourceSelection,
			referencedKind?: ResourceKind,
			referencedBy?: string,
		): Effect.fn.Return<void, ReturnType<typeof usageError>, FileSystem.FileSystem | Path.Path> {
			const key = keyOf(file)
			if (key === undefined || file === physicalLock) {
				return yield* usageError(
					`${file}: resource files must be inside the project and separate from its lockfile.`,
				)
			}
			yield* checkTrackedSpelling(file, key)
			const recordedKind = tracked.get(key)
			if (
				recordedKind !== undefined &&
				referencedKind !== undefined &&
				recordedKind !== referencedKind
			) {
				return yield* wrongKind(key, referencedKind, recordedKind, referencedBy)
			}
			const expected = recordedKind ?? referencedKind
			if (channels.has(key)) {
				if (expected !== undefined && expected !== "channel") {
					return yield* wrongKind(key, expected, "channel", referencedBy)
				}
				return
			}
			const prior = resources.get(key)
			if (prior !== undefined) {
				if (expected !== undefined && prior.definition.kind !== expected) {
					return yield* wrongKind(key, expected, prior.definition.kind, referencedBy)
				}
				return
			}
			if (loading.has(key)) {
				return yield* usageError(
					referencedKind === "automation"
						? `${key}: an automation cannot run itself by file, directly or not. Create it first, then name it by its ID.`
						: `${key}: an agent cannot be its own subagent, directly or not.`,
				)
			}
			yield* checkBoundary(file, false)
			const source = yield* readSource(file, key, selection, expected, referencedBy)
			if (source === undefined) {
				const left = selection === "discovered" ? yield* skippedSource(file, key, false) : undefined
				if (left !== undefined) {
					skipped.push(left)
				}
				return
			}
			if (source.kind === "channel") {
				const definition = yield* withSourceError(key, () => parseChannelDefinition(source.body))
				const references: Array<ProjectChannel["references"][number]> = []
				for (const field of ["agent", "environment"] as const) {
					const reference = definition[field]
					if (reference === undefined || !looksLikePath(reference)) {
						continue
					}
					const target = yield* checkPath(path.resolve(path.dirname(file), reference))
					const targetKey = keyOf(target)
					if (targetKey === undefined || (yield* fileType(target)) !== "File") {
						return yield* usageError(
							`${key}: ${field} must reference an existing ${field} file inside the project (${reference}).`,
						)
					}
					yield* load(target, "explicit", field, `${key}: ${field}`)
					references.push({ field, target: targetKey })
				}
				channels.set(key, { key, definition, document: source.body, references })
				return
			}
			const body = Object.fromEntries(Object.entries(withPendingAgentReferences(source.body)))
			const references: Array<Reference> = []
			loading.add(key)
			for (const reference of yield* referencesFor(source)) {
				const target = yield* checkPath(path.resolve(path.dirname(file), reference.target))
				const targetKey = keyOf(target)
				const field =
					reference.field === "node_agent"
						? `nodes.${reference.node}.agent`
						: reference.field === "node_resource"
							? ["nodes", reference.node, ...reference.within, ...stepPath(reference)].join(".")
							: reference.field === "filters"
								? `filters.${reference.key}`
								: reference.field === "subagent"
									? `subagents.agents[${reference.index}].agent_id`
									: reference.field === "memory_stores"
										? `memory_stores[${reference.index}].memory_store_id`
										: reference.field
				if (targetKey === undefined || (yield* fileType(target)) !== "File") {
					const fromRoot = path.resolve(root, reference.target)
					const meant =
						keyOf(fromRoot) !== undefined && (yield* fileType(fromRoot)) === "File"
							? ` A path starts at the folder of the file it is in. Did you mean ${path.relative(path.dirname(file), fromRoot)}?`
							: ""
					return yield* usageError(
						`${key}: ${field} must reference an existing ${reference.kind} file inside the project (${reference.target}).${meant}`,
					)
				}
				yield* load(target, "explicit", reference.kind, `${key}: ${field}`)
				references.push({ ...reference, target: targetKey })
				if (reference.field === "subagent" || reference.field === "memory_stores") {
					continue
				}
				if (reference.field === "node_agent" || reference.field === "node_resource") {
					const nodes = body.nodes
					if (isJsonObject(nodes)) {
						body.nodes =
							reference.field === "node_agent"
								? withFieldAt(nodes, [reference.node, "agent"], {
										type: "agent",
										id: "agent_pending",
										version: reference.version ?? 1,
									})
								: withFieldAt(
										nodes,
										[reference.node, ...reference.within, ...stepPath(reference)],
										reference.kind === "vault" ? "vlt_pending" : `${reference.kind}_pending`,
									)
					}
					continue
				}
				if (reference.field === "vault_ids" && isJsonArray(body.vault_ids)) {
					body.vault_ids = body.vault_ids.map((id, index) =>
						index === reference.index ? "vlt_pending" : id,
					)
					continue
				}
				if (reference.field === "resources" && isJsonArray(body.resources)) {
					body.resources = body.resources.map((mount, index) =>
						index === reference.index
							? Object.fromEntries([
									...Object.entries(reference.object ?? {}),
									["memory_store_id", "memstore_pending"],
								])
							: mount,
					)
					continue
				}
				if (reference.field === "filters") {
					const ids = isJsonObject(body.filters) ? body.filters[reference.key] : undefined
					if (isJsonObject(body.filters) && isJsonArray(ids)) {
						body.filters = Object.fromEntries([
							...Object.entries(body.filters),
							[
								reference.key,
								ids.with(
									reference.index,
									reference.kind === "agent" ? "agent_pending" : "auto_pending",
								),
							],
						])
					}
					continue
				}
				const placeholder = reference.kind === "agent" ? "agent_pending" : "env_pending"
				if (reference.field === "scope_resource_id" || reference.object === undefined) {
					body[reference.field] = placeholder
				} else {
					const { path: _sourcePath, ...fields } = reference.object
					body[reference.field] = { ...fields, type: "agent", id: placeholder }
				}
			}
			const definition = yield* decodeDefinition(source.kind, body, key)
			loading.delete(key)
			resources.set(key, { key, definition, document: source.body, references })
		})

		const selected = new Map<string, boolean>()
		const scopes: Array<string> = []
		const skillFiles = new Set<string>()
		for (const input of paths) {
			const file = yield* checkPath(yield* resolveInput(input))
			const key = keyOf(file)
			const type = yield* fileType(file)
			if (type === "Directory") {
				yield* checkBoundary(file, true)
				scopes.push(file)
				for (const child of yield* Effect.gen(() => discover(file, physicalLock, false))) {
					if (child.inSkill) {
						skillFiles.add(child.file)
					} else if (!selected.has(child.file)) {
						selected.set(child.file, false)
					}
				}
			} else if (type === "File" || (type === undefined && key !== undefined && tracked.has(key))) {
				selected.set(file, true)
			} else if (
				type === undefined &&
				prune &&
				key !== undefined &&
				Array.from(tracked.keys()).some((trackedKey) => trackedKey.startsWith(`${key}/`))
			) {
				yield* checkBoundary(file, true)
				scopes.push(file)
			} else {
				return yield* usageError(`${file}: expected an existing resource file or directory.`)
			}
		}
		for (const [file, canonical] of (yield* tracking).spellings) {
			if (
				paths.length === 0 ||
				selected.has(canonical) ||
				scopes.some((scope) => projectRelative(path, scope, canonical) !== undefined)
			) {
				selected.set(file, true)
			}
		}
		const deferred: Array<string> = []
		for (const [input, named] of selected) {
			const file = yield* checkPath(input)
			const key = keyOf(file)
			if (key !== undefined) {
				yield* checkTrackedSpelling(file, key)
			}
			const type = yield* fileType(file)
			if (type === "File") {
				const mayDefer = named && key !== undefined && tracked.get(key) === undefined
				yield* load(file, mayDefer ? "defer-untyped" : named ? "explicit" : "discovered")
				if (mayDefer && !resources.has(key)) {
					deferred.push(file)
				}
			} else if (type === undefined && key !== undefined && tracked.has(key)) {
				yield* checkBoundary(file, false)
				missing.add(key)
			} else {
				return yield* usageError(`${file}: expected a regular resource file.`)
			}
		}
		// An automation can supply the kind of an otherwise untyped input.
		for (const file of deferred) {
			yield* load(file, "explicit")
		}
		// A channel without an environment runs in the project's only one.
		for (const [key, channel] of channels) {
			if (channel.definition.environment !== undefined) {
				continue
			}
			const candidates = new Set(
				Array.from(resources.values()).flatMap(({ key, definition }) =>
					definition.kind === "environment" ? [key] : [],
				),
			)
			for (const [trackedKey, kind] of tracked) {
				if (kind === "environment" && !missing.has(trackedKey)) {
					candidates.add(trackedKey)
				}
			}
			const [only, ...others] = candidates
			if (only === undefined || others.length > 0) {
				return yield* usageError(
					`${key}: set environment to an environment file or ID. The project has ${only === undefined ? "no environment" : `${candidates.size} environments (${[...candidates].join(", ")}), counting those its lockfile tracks`}, so the channel cannot use the only one.`,
				)
			}
			if (!resources.has(only)) {
				const file = path.resolve(root, only)
				if ((yield* fileType(file)) !== "File") {
					return yield* usageError(
						`${key}: set environment to an environment file or ID. The project's environment ${only} is missing.`,
					)
				}
				yield* load(file, "explicit", "environment")
			}
			channels.set(key, {
				...channel,
				references: [...channel.references, { field: "environment", target: only }],
			})
		}
		if (prune && missing.size > 0) {
			for (const file of skillFiles) {
				const key = keyOf(file)
				const left = key === undefined ? undefined : yield* skippedSource(file, key, true)
				if (left !== undefined) {
					skipped.push(left)
				}
			}
		}
		return {
			resources: Array.from(resources.values()),
			channels: Array.from(channels.values()),
			missing,
			// A file that another one names is applied, also when discovery passed it over.
			skipped: skipped.filter(({ key }) => !resources.has(key) && !channels.has(key)),
		}
	})
