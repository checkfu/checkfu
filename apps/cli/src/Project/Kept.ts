import type { ProjectLockfile } from "@checkfu/authoring/lockfile"
import { AgentId, ArtifactId } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Path from "effect/Path"
import type { CheckfuClient } from "../Client.ts"
import type { ProjectPlan } from "./Plan.ts"
import type { Resource } from "./Resources.ts"
import { loadProject, pinnedVersion } from "./Source.ts"
import type { Definition, ProjectResource } from "./Source.ts"

type PlannedAgent = Extract<Definition, { readonly kind: "agent" }>["body"]
type SavedAgent = Extract<Resource, { readonly type: "agent" }>
type OpenApiTool = Extract<
	NonNullable<SavedAgent["tools"]>[number],
	{ readonly type: "openapi_toolset" }
>

interface KeptPin {
	readonly kind: "artifact" | "agent"
	readonly id: string
	readonly version: number
}

/** The Skills and the subagents by ID whose version the file leaves to the saved Agent. */
const keptPins = (
	{ references }: ProjectResource,
	desired: PlannedAgent,
	current: SavedAgent,
	fields: ReadonlyArray<string>,
): ReadonlyArray<KeptPin> => {
	const byFile = new Set(
		references.flatMap((reference) => (reference.field === "subagent" ? [reference.index] : [])),
	)
	const skills = (fields.includes("skills") ? [] : (desired.skills ?? [])).flatMap(
		({ artifact_id, version }, index): ReadonlyArray<KeptPin> => {
			const saved = current.skills?.[index]?.version
			return version !== undefined || saved === undefined
				? []
				: [{ kind: "artifact", id: artifact_id, version: saved }]
		},
	)
	const subagents = (fields.includes("subagents") ? [] : (desired.subagents?.agents ?? [])).flatMap(
		({ agent_id, version }, index): ReadonlyArray<KeptPin> => {
			const saved = current.subagents?.agents?.[index]?.version
			return version !== undefined || saved === undefined || byFile.has(index)
				? []
				: [{ kind: "agent", id: agent_id, version: saved }]
		},
	)
	return [...skills, ...subagents]
}

/** What the API gives an operation that states no effect. */
const effectOfMethod = (method: string) =>
	method === "delete"
		? "destructive"
		: method === "get" || method === "head" || method === "options"
			? "read"
			: "write"

const keptToolSettings = (desired: PlannedAgent, saved: OpenApiTool): string | undefined => {
	const stated = desired.tools?.find(
		(tool) => tool.type === "openapi_toolset" && tool.name === saved.name,
	)
	if (stated?.type !== "openapi_toolset" || !("operations" in stated)) {
		return undefined
	}
	const silent = new Set(
		stated.operations.flatMap(({ name, effect }) => (effect === undefined ? [name] : [])),
	)
	const effects = saved.operations.flatMap(({ name, method, effect }) =>
		silent.has(name) && effect !== undefined && effect !== effectOfMethod(method) ? [name] : [],
	)
	const left = [
		...(saved.sign_in !== undefined && stated.sign_in === undefined ? ["sign_in"] : []),
		...(effects.length === 0 ? [] : [`the effect of ${effects.join(", ")}`]),
	]
	return left.length === 0
		? undefined
		: `The file leaves out ${left.join(" and ")} in the toolset ${saved.name}, so the saved values stay until something else in tools changes.`
}

const newestVersion = (
	api: CheckfuClient["api"],
	{ kind, id }: Pick<KeptPin, "kind" | "id">,
): Effect.Effect<number | undefined> => {
	const version =
		kind === "artifact"
			? api.artifacts
					.get({ params: { artifact_id: ArtifactId.make(id) } })
					.pipe(Effect.map((artifact) => artifact.version))
			: api.agents
					.get({ params: { agent_id: AgentId.make(id) }, query: {} })
					.pipe(Effect.map((agent) => agent.version))
	// A key may apply an Agent without reading what it uses, so the note then says less.
	return version.pipe(Effect.orElseSucceed(() => undefined))
}

/** What each Agent file leaves out and the saved Agent therefore keeps, by file. */
export const keptChoices = (api: CheckfuClient["api"], { resources }: ProjectPlan) =>
	Effect.gen(function* () {
		const agents = resources.flatMap(({ row, source, desired, current }) =>
			desired.kind === "agent" &&
			current?.type === "agent" &&
			(row.action === "unchanged" || row.action === "update")
				? [
						{
							file: row.file,
							pins: keptPins(source, desired.body, current, row.fields ?? []),
							tools: row.fields?.includes("tools")
								? []
								: (current.tools ?? []).flatMap((tool) => {
										const kept =
											tool.type === "openapi_toolset"
												? keptToolSettings(desired.body, tool)
												: undefined
										return kept === undefined ? [] : [kept]
									}),
						},
					]
				: [],
		)
		const newest = new Map<string, number | undefined>()
		yield* Effect.forEach(
			new Map(agents.flatMap(({ pins }) => pins.map((pin) => [pin.id, pin] as const))),
			([id, pin]) =>
				Effect.map(newestVersion(api, pin), (version) => {
					newest.set(id, version)
				}),
			{ concurrency: 4, discard: true },
		)
		return new Map(
			agents.flatMap(({ file, pins, tools }) => {
				const notes = [
					...pins.flatMap(({ id, version }) => {
						const latest = newest.get(id)
						return latest === version
							? []
							: [
									`The file names no version of ${id}, so the Agent keeps version ${version}${
										latest === undefined
											? "."
											: `; the newest is ${latest}. Write version: ${latest} to move it.`
									}`,
								]
					}),
					...tools,
				]
				return notes.length === 0 ? [] : [[file, notes.join(" ")] as const]
			}),
		)
	})

/** Whether a file takes the newest version of an Agent each time it is applied. */
const followsAgent = (source: ProjectResource, agentFile: string, id: string): boolean =>
	(source.definition.kind === "automation" && source.definition.body.agent === id) ||
	source.references.some(
		(reference) =>
			reference.target === agentFile &&
			(reference.field === "agent" ||
				reference.field === "node_agent" ||
				reference.field === "subagent") &&
			pinnedVersion(source, reference) === undefined,
	)

/** For each Agent file that gets a new version, the files outside the selection that stay on the old one. */
export const keptOutside = (
	root: string,
	lockFile: string,
	{ resources }: ProjectLockfile,
	selected: ReadonlySet<string>,
	plan: ProjectPlan,
) =>
	Effect.gen(function* () {
		const path = yield* Path.Path
		const updated = plan.resources.flatMap(({ row, desired }) =>
			desired.kind === "agent" && row.action === "update" && row.id !== undefined
				? [{ file: row.file, id: row.id }]
				: [],
		)
		const outside =
			updated.length === 0
				? []
				: Object.entries(resources).filter(
						([file, { kind }]) =>
							(kind === "automation" || kind === "agent") && !selected.has(file),
					)
		const sources = yield* Effect.forEach(outside, ([file, { kind }]) =>
			loadProject(root, lockFile, [path.join(root, file)], new Map([[file, kind]]), false).pipe(
				Effect.map((project) => project.resources.filter(({ key }) => key === file)),
				// A broken file outside the selection does not concern this apply.
				Effect.orElseSucceed(() => []),
			),
		)
		return new Map(
			updated.flatMap(({ file, id }) => {
				const files = sources
					.flat()
					.flatMap((source) => (followsAgent(source, file, id) ? [source.key] : []))
				const [first] = files
				return first === undefined
					? []
					: [
							[
								file,
								files.length === 1
									? `${first} keeps the version it has until you apply it too, for example with \`checkfu apply .\`.`
									: `${files.join(", ")} keep the version they have until you apply them too, for example with \`checkfu apply .\`.`,
							] as const,
						]
			}),
		)
	})
