import type { PendingCreate, ProjectLockfile } from "@checkfu/authoring/lockfile"
import { agentProjectDefinition } from "@checkfu/authoring/project"
import { AgentId, AutomationSessionInputs } from "@checkfu/sdk/Schemas"
import type { AgentSubagents } from "@checkfu/sdk/Schemas"
import * as Cache from "effect/Cache"
import * as Effect from "effect/Effect"
import * as Struct from "effect/Struct"
import type { CheckfuClient } from "../Client.ts"
import { formatClientError, isApiErrorEnvelope } from "../Errors.ts"
import { channelDependents, detailedChannelPlan, planChannels } from "./Channels.ts"
import {
	automationDependencyIds,
	budgetCreateFields,
	configurationChanges,
	matchesConfiguration,
	configurationFields,
	desiredBody,
	environmentProblem,
	fingerprint,
	invalidSkill,
	keptSettings,
	savedFields,
	omitsCredential,
	unnamedCredential,
	listLiveAutomations,
	listResources,
	makeAutomationAgentPinResolver,
	readRemote,
	remoteBody,
	remoteChanged,
} from "./Resources.ts"
import type { Resource } from "./Resources.ts"
import { pinnedVersion, withReferenceIds } from "./Source.ts"
import type { AppliedReference, Definition, ProjectResource, loadProject } from "./Source.ts"

export interface PlanRow {
	readonly file: string
	readonly action:
		| "create"
		| "update"
		| "unchanged"
		| "archive"
		| "delete"
		| "revoke"
		| "forget"
		| "skipped"
		| "blocked"
	readonly id?: string
	readonly fields?: ReadonlyArray<string>
	readonly reason?: string
}

interface AgentPin {
	readonly id: string
	readonly version: number
}

interface PlannedResource {
	readonly row: PlanRow
	readonly source: ProjectResource
	readonly current: Resource | null
	readonly desired: Definition
	readonly deferredReferences: ProjectResource["references"]
	readonly pending: PendingCreate | undefined
	readonly replayAgent: AgentPin | undefined
	readonly selectedAgent: string | undefined
}

export const hashOf = (remote: Resource): string => fingerprint(remoteBody(remote))

const withoutCredential = (agent: Extract<Resource, { readonly type: "agent" }>) => ({
	...agent,
	model: Struct.omit(agent.model, ["provider_credential_id"]),
})

/** The hash of an Agent without regard to its credential, for a file that names none. */
const openHashOf = (remote: Resource): string =>
	hashOf(
		remote.type === "agent"
			? { ...remote, model: { ...remote.model, provider_credential_id: null } }
			: remote,
	)

/** The hash the lock file keeps for a resource that matches its file. */
export const lockHashOf = (remote: Resource, desired: Definition): string =>
	desired.kind === "agent" && omitsCredential(desired.body) ? openHashOf(remote) : hashOf(remote)

/** Whether a resource is still as the last apply left it. */
const isAsApplied = (remote: Resource, hash: string, desired?: Definition): boolean =>
	hashOf(remote) === hash ||
	openHashOf(remote) === hash ||
	// The Agent had no credential then, and its file does not name the one it has now.
	(remote.type === "agent" &&
		desired !== undefined &&
		unnamedCredential(remote, desired.body) !== undefined &&
		hashOf(withoutCredential(remote)) === hash)

/** What changed on the server since the last apply. Only an Agent keeps the versions that say it. */
const editedSince = (
	api: CheckfuClient["api"],
	current: Resource,
	hash: string,
	desired: Definition,
) =>
	current.type !== "agent"
		? Effect.succeed([])
		: api.agents.listVersions({ params: { agent_id: current.id }, query: { limit: 100 } }).pipe(
				Effect.map(({ data }) => {
					const applied = data.find((version) => isAsApplied(version, hash, desired))
					const compared =
						unnamedCredential(current, desired.body) === undefined
							? current
							: withoutCredential(current)
					return applied === undefined
						? []
						: Object.keys(configurationChanges(applied, agentProjectDefinition(compared).body))
				}),
				// The plan is blocked either way, and says less without it.
				Effect.orElseSucceed(() => []),
			)

const agentPin = (definition: Definition | undefined): AgentPin | undefined => {
	const agent = definition?.kind === "automation" ? definition.body.agent : undefined
	return typeof agent === "object" && agent.version !== undefined
		? { id: agent.id, version: agent.version }
		: undefined
}

export const pendingDefinition = (source: ProjectResource, pending: PendingCreate) => {
	if (source.definition.kind !== pending.kind) {
		return undefined
	}
	const lookup = ({ field, target }: ProjectResource["references"][number]) => {
		if (field === "filters" || field === "scope_resource_id") {
			const id =
				pending.kind === "webhook" || pending.kind === "budget"
					? pending.dependencies.attachments?.[target]
					: undefined
			return id === undefined ? undefined : { id }
		}
		if (pending.kind === "agent") {
			if (field === "memory_stores") {
				const id = pending.dependencies?.attachments?.[target]
				return id === undefined ? undefined : { id }
			}
			return pending.dependencies?.subagents[target]
		}
		if (pending.kind !== "automation" || field === "subagent" || field === "memory_stores") {
			return undefined
		}
		if (field === "node_agent") {
			return pending.dependencies.node_agents?.[target]
		}
		if (field === "resources" || field === "vault_ids" || field === "node_resource") {
			const id = pending.dependencies.attachments?.[target]
			return id === undefined ? undefined : { id }
		}
		const binding = pending.dependencies[field]
		return binding?.path === target ? binding : undefined
	}
	if (source.references.some((reference) => lookup(reference) === undefined)) {
		return undefined
	}
	const definition = desiredBody(withReferenceIds(source, lookup))
	const savedAgent = pending.kind === "automation" ? pending.dependencies.agent : undefined
	const resolved =
		definition.kind === "automation" &&
		savedAgent !== undefined &&
		"version" in savedAgent &&
		definition.body.agent === savedAgent.id
			? {
					...definition,
					body: {
						...definition.body,
						agent: {
							type: "agent" as const,
							id: savedAgent.id,
							version: savedAgent.version,
						},
					},
				}
			: definition
	return fingerprint(resolved) === pending.hash ? resolved : undefined
}

const unreadReason = (what: "channels" | "agents", message: string) =>
	`The workspace's ${what} could not be read, so one of them may still use it: ${message}`

export const archiveFirst = (kind: "memory_store" | "vault", id: string) =>
	`--prune does not archive a ${kind === "vault" ? "vault" : "memory store"}. If it is no longer needed, run \`checkfu ${
		kind === "vault"
			? `vaults archive --vault-id ${id}`
			: `memory-stores archive --memory-store-id ${id}`
	}\`, then apply with --prune.${
		kind === "vault"
			? " Archiving erases its secrets."
			: " Archiving makes it read-only, and no new Session can mount it. If an Automation still uses it, first change it and apply without --prune, or run `checkfu automations archive --automation-id <id>`."
	}`

/** Why a create or an update that pins an Agent version of the project is refused: the Agent will have no such version. */
const missingVersion = (source: ProjectResource, versionOf: (file: string) => number | undefined) =>
	source.references.flatMap((reference) => {
		const pinned = pinnedVersion(source, reference)
		const newest = versionOf(reference.target)
		return pinned === undefined || newest === undefined || pinned.version <= newest
			? []
			: [
					`${pinned.field} pins version ${pinned.version} of ${reference.target}, whose newest version in this workspace will be ${newest}. Name the Agent without a version.`,
				]
	})[0]

/**
 * The archives that would leave an Agent with an archived subagent, which can then start no Session, by
 * the file of the Agent being archived, with the Agents that still list it. `isKept` says which of the
 * archives are blocked already: such an Agent stays, and with it its subagents.
 */
const subagentDependents = (
	api: CheckfuClient["api"],
	resources: ReadonlyArray<PlannedResource>,
	state: ProjectLockfile,
	archived: ReadonlyMap<
		string,
		{ readonly file: string; readonly agent: Extract<Resource, { readonly type: "agent" }> }
	>,
	isKept: (file: string) => boolean,
) =>
	Effect.gen(function* () {
		const dependents = new Map<string, Set<string>>()
		if (archived.size === 0) {
			return { dependents, unread: undefined }
		}
		const uses = (label: string, subagents: AgentSubagents | null | undefined) => {
			for (const { agent_id } of subagents?.agents ?? []) {
				const used = archived.get(agent_id)
				if (used !== undefined) {
					const known = dependents.get(used.file)
					dependents.set(used.file, (known ?? new Set<string>()).add(label))
					if (known === undefined && !isKept(used.file)) {
						uses(used.file, used.agent.subagents)
					}
				}
			}
		}
		const planned = new Set<string>()
		for (const { row, current, desired } of resources) {
			if (current?.type === "agent") {
				planned.add(current.id)
			}
			if (row.action === "blocked") {
				uses(row.file, current?.type === "agent" ? current.subagents : undefined)
			} else if (desired.kind === "agent") {
				uses(row.file, desired.body.subagents)
			}
		}
		const files = new Map(
			Object.entries(state.resources).map(([file, entry]) => [entry.id, file] as const),
		)
		const listed = yield* listResources(api, "agent").pipe(
			Effect.catch(({ message }) => Effect.succeed(message)),
		)
		for (const agent of typeof listed === "string" ? [] : listed) {
			if (
				agent.type === "agent" &&
				agent.archived_at === null &&
				!planned.has(agent.id) &&
				!archived.has(agent.id)
			) {
				uses(files.get(agent.id) ?? agent.id, agent.subagents)
			}
		}
		for (const { file, agent } of archived.values()) {
			if (isKept(file)) {
				uses(file, agent.subagents)
			}
		}
		return { dependents, unread: typeof listed === "string" ? listed : undefined }
	})

/** A literal ID can follow a selected Agent, but must stay an ID in a pending create. */
const inApplyOrder = (sources: ReadonlyArray<ProjectResource>, state: ProjectLockfile) => {
	const files = new Map(sources.map((source) => [source.key, source]))
	const agents = new Map<string, string>()
	for (const { key, definition } of sources) {
		const entry = state.resources[key]
		if (definition.kind === "agent" && entry?.kind === "agent") {
			agents.set(entry.id, key)
		}
	}
	const ordered = new Map<ProjectResource, string | undefined>()
	const visit = (source: ProjectResource) => {
		if (ordered.has(source)) {
			return
		}
		const { definition, references } = source
		const agent = definition.kind === "automation" ? definition.body.agent : undefined
		const selected =
			typeof agent === "string" && !references.some((ref) => ref.field === "agent")
				? agents.get(agent)
				: undefined
		const targets = references.map((ref) => ref.target)
		if (selected !== undefined) {
			targets.push(selected)
		}
		for (const target of targets) {
			const dependency = files.get(target)
			if (dependency !== undefined) {
				visit(dependency)
			}
		}
		ordered.set(source, selected)
	}
	for (const source of sources) {
		visit(source)
	}
	return ordered
}

export const planProject = (
	client: CheckfuClient,
	project: Effect.Success<ReturnType<typeof loadProject>>,
	state: ProjectLockfile,
	options: { readonly force: boolean; readonly prune: boolean; readonly rotateSecrets: boolean },
	secondLockFile: string,
) =>
	Effect.gen(function* () {
		const { api } = client
		const applied = new Map<string, AppliedReference>()
		const blockedFiles = new Map<string, string | undefined>()
		const createdAgents = new Set<string>()
		const pinAutomationAgent = yield* makeAutomationAgentPinResolver(api, project.resources.length)
		const profiles = yield* Cache.make({
			capacity: project.resources.length,
			lookup: (id: string) =>
				api.agents.listProfiles({ params: { agent_id: AgentId.make(id) } }).pipe(
					Effect.map(({ data }) => data.map(({ name }) => name)),
					Effect.catch((error) => {
						if (isApiErrorEnvelope(error) && error.error.type === "permission_error") {
							return Effect.undefined
						}
						if (isApiErrorEnvelope(error) && error.error.type === "not_found_error") {
							return Effect.succeed(error.error.message)
						}
						return Effect.fail(formatClientError(error))
					}),
				),
		})
		const credentialLabels = yield* Cache.make({
			capacity: project.resources.length,
			lookup: (id: string) =>
				api.provider_credentials.get({ params: { credential_id: id } }).pipe(
					Effect.map(({ display_name }) => `${JSON.stringify(display_name)} (${id})`),
					// The name is only for the reader; a key without the right to read it still applies.
					Effect.orElseSucceed(() => id),
				),
		})
		const credentialInUse = (current: Resource, desired: Definition) =>
			Effect.gen(function* () {
				const credential = unnamedCredential(current, desired.body)
				return credential === undefined
					? undefined
					: `The file does not set model.provider_credential_id. The Agent uses the saved credential ${yield* Cache.get(credentialLabels, credential)}.`
			})
		const resources: Array<PlannedResource> = []
		for (const [source, selectedAgent] of inApplyOrder(project.resources, state)) {
			const { key: file, definition } = source
			const entry = state.resources[file]
			const pending = state.pending_creates?.[file]
			const current =
				entry === undefined || entry.kind === "channel"
					? null
					: yield* readRemote(api, entry.kind, entry.id)
			const replacing = current === null || current.archived_at !== null
			const activeOverlap =
				pending !== undefined && current !== null && current.archived_at === null
			const replay =
				pending === undefined || activeOverlap ? undefined : pendingDefinition(source, pending)
			// A budget and a webhook name an agent without a version, so a blocked one still resolves.
			const byIdOnly = definition.kind === "budget" || definition.kind === "webhook"
			const resolve = (target: string): AppliedReference | undefined => {
				const id = byIdOnly ? blockedFiles.get(target) : undefined
				return applied.get(target) ?? (id === undefined ? undefined : { id })
			}
			const deferredReferences = source.references.filter(
				({ target }) => resolve(target) === undefined,
			)
			const requested = desiredBody(
				withReferenceIds(source, (ref) => resolve(ref.target)),
				replacing || pending !== undefined ? null : current,
			)
			const selected = selectedAgent === undefined ? undefined : applied.get(selectedAgent)
			const desired =
				activeOverlap || deferredReferences.some(({ field }) => field === "agent")
					? requested
					: yield* pinAutomationAgent(requested, selected)
			let row: PlanRow
			if (entry !== undefined && entry.kind !== definition.kind) {
				row = {
					file,
					action: "blocked",
					id: entry.id,
					reason: `File changed type from ${entry.kind} to ${definition.kind}.`,
				}
			} else if (activeOverlap) {
				row = {
					file,
					action: "blocked",
					id: current.id,
					reason: `The active resource ${current.id} shares this path with a pending create. Inspect the lock file history and resolve the two entries before applying.`,
				}
			} else if (pending !== undefined && replay === undefined) {
				row = {
					file,
					action: "blocked",
					reason:
						"A create is awaiting confirmation. Restore the original definition and its references, then apply it once.",
				}
			} else if (pending !== undefined || entry === undefined) {
				row = { file, action: "create" }
			} else if (replacing) {
				row = options.force
					? { file, action: "create", reason: `Replace ${entry.id}.` }
					: {
							file,
							action: "blocked",
							id: entry.id,
							reason:
								current === null
									? `This workspace has no such resource. If the lock file belongs to another workspace, pass --lock-file ${JSON.stringify(secondLockFile)} to give this one its own. If the resource was deleted, use --force to create it again.`
									: "Resource was archived. Use --force to replace it.",
						}
			} else if (deferredReferences.length === 0 && matchesConfiguration(current, desired)) {
				row = { file, action: "unchanged", id: current.id }
			} else {
				const fields = Object.keys(configurationChanges(current, desired.body))
				const fixed =
					current.type === "budget"
						? fields.filter((field) => budgetCreateFields.includes(field))
						: []
				row =
					fixed.length > 0
						? {
								file,
								action: "blocked",
								id: current.id,
								reason: `${fixed.join(", ")} can only be set when a budget is created. Put the new budget in another file and remove this one with --prune.`,
								fields,
							}
						: !isAsApplied(current, entry.hash, desired) && !options.force
							? {
									file,
									action: "blocked",
									id: current.id,
									reason: [
										remoteChanged(
											fields,
											definition,
											yield* editedSince(api, current, entry.hash, desired),
										),
										yield* credentialInUse(current, desired),
									]
										.filter((sentence) => sentence !== undefined)
										.join(" "),
									fields,
								}
							: { file, action: "update", id: current.id, fields }
			}
			if (
				pending === undefined &&
				(row.action === "create" || (row.action === "update" && row.fields?.includes("config")))
			) {
				const reason = environmentProblem(desired, row.action === "update" ? current : null)
				if (reason !== undefined) {
					row = { ...row, action: "blocked", reason }
				}
			}
			if (current !== null && (row.action === "unchanged" || row.action === "update")) {
				const kept = keptSettings(source.definition, current)
				if (kept.length > 0) {
					row = {
						...row,
						reason: `The file leaves out ${kept.map((field) => `config.${field}`).join(", ")}, so the saved values stay. Set config.networking to replace the whole config.`,
					}
				}
			}
			if (pending === undefined && (row.action === "create" || row.action === "update")) {
				const reason = missingVersion(source, (target) =>
					createdAgents.has(target) ? 1 : applied.get(target)?.version,
				)
				if (reason !== undefined) {
					row = { ...row, action: "blocked", reason }
				}
			}
			if (current !== null && (row.action === "unchanged" || row.action === "update")) {
				const reason = yield* credentialInUse(current, desired)
				if (reason !== undefined) {
					row = { ...row, reason }
				}
			}
			const blockedTarget = deferredReferences.find(({ target }) => blockedFiles.has(target))
			if (blockedTarget !== undefined && row.action !== "blocked" && row.action !== "unchanged") {
				row = {
					file,
					action: "blocked",
					...(row.id === undefined ? {} : { id: row.id }),
					reason: `Depends on ${blockedTarget.target}, which is blocked.`,
				}
			}
			if (
				pending === undefined &&
				desired.kind === "automation" &&
				(row.action === "create" || (row.action === "update" && row.fields?.includes("agent")))
			) {
				const { agent } = desired.body
				if (typeof agent === "object" && agent.profile !== undefined) {
					const target = source.references.find((ref) => ref.field === "agent")?.target
					if (target !== undefined && createdAgents.has(target)) {
						row = {
							...row,
							action: "blocked",
							reason: `The new Agent ${target} has no profile ${agent.profile}. Apply that Agent file alone with this lock file, create the profile with checkfu agents create-profile, then apply again.`,
						}
					} else if (target === undefined || applied.has(target)) {
						const names = yield* Cache.get(profiles, agent.id)
						if (typeof names === "string") {
							row = { ...row, action: "blocked", reason: names }
						} else if (names !== undefined && !names.includes(agent.profile)) {
							row = {
								...row,
								action: "blocked",
								reason: `Agent ${agent.id} has no profile ${agent.profile}. Check the Agent ID and profile name or create the profile with checkfu agents create-profile.`,
							}
						}
					}
				}
			}
			// A pending create can already be committed, so its idempotent replay takes precedence.
			if (
				pending === undefined &&
				desired.kind === "automation" &&
				(row.action === "create" ||
					(row.action === "update" &&
						row.fields?.some(
							(field) =>
								field === "agent" ||
								field === "environment_id" ||
								field === "nodes" ||
								Object.hasOwn(AutomationSessionInputs.fields, field),
						)))
			) {
				const reason = yield* invalidSkill(
					api,
					[
						...(desired.body.resources ?? []),
						...Object.values(desired.body.nodes ?? {}).flatMap((node) =>
							node.type === "agent" ? (node.resources ?? []) : [],
						),
					].filter((resource) => resource.type === "skill"),
				)
				if (reason !== undefined) {
					row = { ...row, action: "blocked", reason }
				}
			}
			if (
				pending === undefined &&
				desired.kind === "agent" &&
				(row.action === "create" || (row.action === "update" && row.fields?.includes("skills")))
			) {
				const reason = yield* invalidSkill(api, desired.body.skills ?? [])
				if (reason !== undefined) {
					row = { ...row, action: "blocked", reason }
				}
			}
			// A blocked resource keeps its id, so a reference to it is not compared as a path.
			if (row.action === "blocked") {
				const kept =
					current !== null && !replacing && pending === undefined && entry?.kind === definition.kind
						? current
						: undefined
				blockedFiles.set(file, kept?.id)
				if (kept !== undefined && kept.type !== "agent") {
					applied.set(file, { id: kept.id })
				}
			}
			if (current !== null && (row.action === "unchanged" || row.action === "update")) {
				applied.set(
					file,
					current.type === "agent"
						? { id: current.id, version: current.version + Number(row.action === "update") }
						: { id: current.id },
				)
			}
			if (pending === undefined && row.action === "create" && definition.kind === "agent") {
				createdAgents.add(file)
			}
			resources.push({
				row,
				source,
				current: replacing ? null : current,
				desired,
				deferredReferences,
				pending,
				selectedAgent: selected?.version === undefined || activeOverlap ? undefined : selectedAgent,
				replayAgent: agentPin(replay),
			})
		}

		const removed: Array<{ readonly row: PlanRow; readonly remote: Resource | null }> = []
		for (const file of project.missing) {
			const entry = state.resources[file]
			if (entry?.kind === "channel") {
				continue
			}
			if (state.pending_creates?.[file] !== undefined) {
				removed.push({
					row: {
						file,
						action: "blocked",
						reason: "A create is awaiting confirmation. Restore its file and apply it once.",
					},
					remote: null,
				})
			} else if (entry !== undefined && !options.prune) {
				removed.push({
					row: {
						file,
						action: "skipped",
						id: entry.id,
						reason:
							entry.kind === "memory_store" || entry.kind === "vault"
								? `Source file is missing. ${archiveFirst(entry.kind, entry.id)}`
								: `Source file is missing. Use --prune to ${entry.kind === "webhook" ? "delete" : "archive"} it.`,
					},
					remote: null,
				})
			} else if (entry !== undefined) {
				const remote = yield* readRemote(api, entry.kind, entry.id)
				if (remote === null || remote.archived_at !== null) {
					removed.push({ row: { file, action: "forget", id: entry.id }, remote: null })
				} else if (remote.type === "memory_store" || remote.type === "vault") {
					removed.push({
						row: {
							file,
							action: "blocked",
							id: entry.id,
							reason: `Source file is missing. ${archiveFirst(remote.type, entry.id)}`,
						},
						remote,
					})
				} else if (!isAsApplied(remote, entry.hash) && !options.force) {
					removed.push({
						row: {
							file,
							action: "blocked",
							id: entry.id,
							reason: `Remote configuration changed. Use --force with --prune to ${remote.type === "webhook" ? "delete" : "archive"} it.`,
						},
						remote,
					})
				} else {
					removed.push({
						row: { file, action: remote.type === "webhook" ? "delete" : "archive", id: entry.id },
						remote,
					})
				}
			}
		}
		// An automation can refer to an agent or environment that is also being archived.
		removed.sort(
			(a, b) => Number(b.remote?.type === "automation") - Number(a.remote?.type === "automation"),
		)
		const archivedAutomations = new Map<string, Extract<Resource, { type: "automation" }>>()
		const archivedDependencies = new Map<string, string>()
		for (const { row, remote } of removed) {
			if (row.action === "archive" && remote !== null) {
				archivedDependencies.set(remote.id, row.file)
				if (remote.type === "automation") {
					archivedAutomations.set(remote.id, remote)
				}
			}
		}
		const retainedBy = new Map<string, Set<string>>()
		const retainedAutomations: Array<{
			readonly file: string
			readonly automation: Extract<Resource, { type: "automation" }>
		}> = []
		const checkDependencies = (file: string, ids: ReadonlyArray<string>) => {
			for (const id of ids) {
				const dependency = archivedDependencies.get(id)
				if (dependency !== undefined) {
					const automation = archivedAutomations.get(id)
					if (automation !== undefined && !retainedBy.has(dependency)) {
						retainedAutomations.push({ file: dependency, automation })
					}
					const references = retainedBy.get(dependency) ?? new Set<string>()
					references.add(file)
					retainedBy.set(dependency, references)
				}
			}
		}
		if (archivedDependencies.size > 0) {
			const selected = new Set<string>()
			const updatedAutomations = new Set<string>()
			for (const { row, current, desired } of resources) {
				selected.add(row.file)
				if (desired.kind === "automation") {
					checkDependencies(row.file, automationDependencyIds(desired.body))
					if (row.action === "update" && current?.type === "automation") {
						updatedAutomations.add(current.id)
					}
				}
			}
			const trackedAutomations = new Map<string, string>()
			for (const [file, entry] of Object.entries(state.resources)) {
				if (entry.kind === "automation") {
					trackedAutomations.set(entry.id, file)
				}
			}
			const inspected = new Set<string>()
			for (const remote of yield* listLiveAutomations(api)) {
				inspected.add(remote.id)
				if (!updatedAutomations.has(remote.id) && !archivedAutomations.has(remote.id)) {
					checkDependencies(
						trackedAutomations.get(remote.id) ?? remote.id,
						automationDependencyIds(remote),
					)
				}
			}
			// A known automation can be retrieved before it appears in the deployment listing.
			for (const [id, file] of trackedAutomations) {
				if (!selected.has(file) && !archivedAutomations.has(id) && !inspected.has(id)) {
					const remote = yield* readRemote(api, "automation", id)
					if (remote?.type === "automation" && remote.archived_at === null) {
						checkDependencies(file, automationDependencyIds(remote))
					}
				}
			}
			for (const [file, pending] of Object.entries(state.pending_creates ?? {})) {
				if (!selected.has(file) && pending.kind === "automation") {
					const { agent, environment_id, attachments, node_agents } = pending.dependencies
					checkDependencies(file, [
						...(agent === undefined ? [] : [agent.id]),
						...(environment_id === undefined ? [] : [environment_id.id]),
						...Object.values(attachments ?? {}),
						...Object.values(node_agents ?? {}).map(({ id }) => id),
					])
				}
			}
			for (const { file, automation } of retainedAutomations) {
				checkDependencies(file, automationDependencyIds(automation))
			}
		}
		const channels = yield* planChannels(
			client,
			project.channels,
			project.missing,
			state,
			(path) => applied.get(path)?.id ?? blockedFiles.get(path),
			options,
		)
		const archived = removed.flatMap(({ row, remote }) =>
			row.action === "archive" && (remote?.type === "agent" || remote?.type === "environment")
				? [{ file: row.file, remote }]
				: [],
		)
		const channelUsers = yield* channelDependents(
			api,
			channels,
			state,
			new Map(archived.map(({ file, remote }) => [remote.id, file])),
		)
		const agentUsers = yield* subagentDependents(
			api,
			resources,
			state,
			new Map(
				archived.flatMap(({ file, remote }) =>
					remote.type === "agent" ? [[remote.id, { file, agent: remote }] as const] : [],
				),
			),
			(file) =>
				retainedBy.has(file) ||
				channelUsers.unread !== undefined ||
				channelUsers.dependents.has(file),
		)
		const removals = removed.map((item) => {
			const { file } = item.row
			const automations = retainedBy.get(file)
			const users = channelUsers.dependents.get(file)
			const parents = agentUsers.dependents.get(file)
			const isAgent = item.remote?.type === "agent"
			const reason =
				automations !== undefined
					? `Automation dependencies in ${Array.from(automations).join(", ")} must be resolved before archiving.`
					: users !== undefined
						? `Channels ${Array.from(users).join(", ")} use it. Point them elsewhere or revoke them before archiving.`
						: parents !== undefined
							? `Agents ${Array.from(parents).join(", ")} use it as a subagent. Take it out of their subagents before archiving.`
							: item.row.action !== "archive"
								? undefined
								: channelUsers.unread !== undefined &&
									  (isAgent || item.remote?.type === "environment")
									? unreadReason("channels", channelUsers.unread)
									: agentUsers.unread !== undefined && isAgent
										? unreadReason("agents", agentUsers.unread)
										: undefined
			return reason === undefined
				? item
				: { ...item, row: { ...item.row, action: "blocked" as const, reason } }
		})
		return {
			resources,
			removed: removals,
			channels,
			rows: [
				...resources.map(({ row }) => row),
				...channels.channels.map(({ row }) => row),
				...removals.map(({ row }) => row),
				...channels.removed.map(({ row }) => row),
			],
		}
	})

export type ProjectPlan = Effect.Success<ReturnType<typeof planProject>>

const attachmentPaths = (
	references: ProjectResource["references"],
	field: "resources" | "vault_ids",
) =>
	new Map(
		references.flatMap((reference) =>
			reference.field === field && reference.index !== undefined
				? [[reference.index, reference.target] as const]
				: [],
		),
	)

const automationRecovery = ({
	replayAgent,
	desired,
	source,
	deferredReferences,
}: PlannedResource) => {
	if (replayAgent === undefined) {
		return undefined
	}
	const replay = { agent: replayAgent }
	const deferredAgent = deferredReferences.find(({ field }) => field === "agent")
	if (deferredAgent?.field === "agent") {
		const authored = source.document["agent"]
		const reference =
			typeof authored === "string"
				? authored
				: (deferredAgent.object?.["path"] ?? deferredAgent.object?.["id"])
		return {
			replay,
			reconcile_if_needed: {
				agent: {
					reference: typeof reference === "string" ? reference : deferredAgent.target,
					deferred: true,
				},
			},
		}
	}
	const plannedAgent = agentPin(desired)
	if (
		plannedAgent === undefined ||
		(plannedAgent.id === replayAgent.id && plannedAgent.version === replayAgent.version)
	) {
		return { replay }
	}
	return { replay, reconcile_if_needed: { agent: plannedAgent } }
}

export const detailedPlan = (plan: ProjectPlan) => [
	...plan.resources.map((resource) => {
		const { row, source, current, desired, deferredReferences, pending } = resource
		const deferred = new Set(deferredReferences.map(({ field }) => field))
		if (row.action === "create") {
			const configuration =
				pending === undefined &&
				desired.kind === "automation" &&
				desired.body.agent !== undefined &&
				!deferred.has("agent")
					? Object.fromEntries([...Object.entries(source.document), ["agent", desired.body.agent]])
					: source.document
			const recovery = automationRecovery(resource)
			return { ...row, configuration, ...(recovery === undefined ? {} : { recovery }) }
		}
		if (row.fields !== undefined && current !== null) {
			const before = new Map<string, unknown>(Object.entries(savedFields(current, desired.body)))
			const after = new Map<string, unknown>(
				Object.entries(configurationFields(desired.kind, desired.body)),
			)
			if (desired.kind === "automation") {
				const memoryPaths = attachmentPaths(deferredReferences, "resources")
				const vaultPaths = attachmentPaths(deferredReferences, "vault_ids")
				if (memoryPaths.size > 0) {
					after.set(
						"resources",
						desired.body.resources?.map((mount, index) => {
							const path = memoryPaths.get(index)
							return path !== undefined && mount.type === "memory_store"
								? { ...mount, memory_store_id: path }
								: mount
						}),
					)
				}
				if (vaultPaths.size > 0) {
					after.set(
						"vault_ids",
						desired.body.vault_ids?.map((id, index) => vaultPaths.get(index) ?? id),
					)
				}
			}
			return {
				...row,
				changes: Object.fromEntries(
					row.fields.map((field) => [
						field,
						{
							from: before.get(field),
							to:
								((field === "agent" || field === "environment_id") && deferred.has(field)) ||
								(field === "nodes" &&
									(deferred.has("node_agent") || deferred.has("node_resource"))) ||
								(field === "filters" && deferred.has("filters")) ||
								(field === "subagents" && deferred.has("subagent")) ||
								(field === "memory_stores" && deferred.has("memory_stores"))
									? source.document[field]
									: after.get(field),
						},
					]),
				),
			}
		}
		return row
	}),
	...detailedChannelPlan(plan.channels),
	...plan.removed.map(({ row }) => row),
]
