import { channelCreateInputs, channelSenderSettings } from "@checkfu/authoring/channel"
import { projectLockfileName } from "@checkfu/authoring/lockfile"
import type { LockEntry } from "@checkfu/authoring/lockfile"
import { resourceKinds } from "@checkfu/authoring/project"
import type { ResourceKind } from "@checkfu/authoring/project"
import type { AutomationSessionInputs } from "@checkfu/sdk/Schemas"
import * as Argument from "effect/cli/Argument"
import * as Command from "effect/cli/Command"
import * as Flag from "effect/cli/Flag"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Option from "effect/Option"
import * as Path from "effect/Path"
import * as Schema from "effect/Schema"
import { stringify } from "yaml"
import { listAll } from "../ChannelSetup.ts"
import { formatClientError, isApiErrorEnvelope, usageError } from "../Errors.ts"
import { COMMAND } from "../Invocation.ts"
import { channelHash, channelRequirements } from "../Project/Channels.ts"
import { projectTarget, withProjectLock, writeLockfile } from "../Project/Lockfile.ts"
import { hashOf } from "../Project/Plan.ts"
import {
	automationDependencyIds,
	listResources,
	pageQuery,
	remoteBody,
} from "../Project/Resources.ts"
import type { Resource } from "../Project/Resources.ts"
import { directories, fileType } from "../Project/Source.ts"
import { getClient, renderOutput } from "../RootCommand.ts"
import { writeStderrLine } from "../TerminalOutput.ts"
import { isJsonArray, isJsonObject } from "../Project/Json.ts"

const exportable = [...resourceKinds.map((kind) => directories[kind]), "channels"]

const flags = {
	folder: Argument.String("folder").pipe(
		Argument.optional,
		Argument.withDescription(
			"The folder to write the project into; it must not have a lockfile yet",
		),
	),
	path: Flag.String("path").pipe(Flag.optional, Flag.withDescription("The same folder, as a flag")),
	include: Flag.String("include").pipe(
		Flag.optional,
		Flag.withDescription(`Only these, comma separated: ${exportable.join(", ")}`),
	),
}

const nameOf = (resource: Resource) =>
	resource.type === "vault"
		? resource.display_name
		: resource.type === "webhook"
			? resource.description || new URL(resource.url).hostname
			: resource.name

const slug = (text: string) =>
	text
		.normalize("NFKD")
		.toLowerCase()
		.replaceAll(/[^a-z0-9]+/gu, "-")
		.replaceAll(/^-+|-+$/gu, "")
		.slice(0, 60)

const withField = (
	object: Schema.JsonObject,
	field: string,
	value: Schema.Json | undefined,
): Schema.JsonObject =>
	value === undefined ? object : Object.fromEntries([...Object.entries(object), [field, value]])

interface PlannedFile {
	readonly file: string
	readonly contents: string
	readonly entry: LockEntry
}

interface Exported {
	/** The file's path as another resource's file names it. */
	readonly reference: string
	readonly version?: number
}

const agentReference = (
	pin: Schema.Json | undefined,
	files: ReadonlyMap<string, Exported>,
): Schema.Json | undefined => {
	if (!isJsonObject(pin) || typeof pin["id"] !== "string") {
		return pin
	}
	const file = files.get(pin["id"])
	if (file === undefined) {
		return pin
	}
	const profile = pin["profile"]
	if (typeof profile === "string") {
		return { path: file.reference, profile }
	}
	const version = pin["version"]
	return version === undefined || version === file.version
		? file.reference
		: { path: file.reference, version }
}

const idReference = (id: Schema.Json | undefined, files: ReadonlyMap<string, Exported>) =>
	typeof id === "string" ? (files.get(id)?.reference ?? id) : id

const withAttachmentFiles = (
	object: Schema.JsonObject,
	files: ReadonlyMap<string, Exported>,
): Schema.JsonObject => {
	const ids = object["vault_ids"]
	const resources = object["resources"]
	const linked = isJsonArray(ids)
		? withField(
				object,
				"vault_ids",
				ids.map((id) => idReference(id, files) ?? id),
			)
		: object
	return isJsonArray(resources)
		? withField(
				linked,
				"resources",
				resources.map((mount) =>
					isJsonObject(mount) && mount["type"] === "memory_store"
						? withField(mount, "memory_store_id", idReference(mount["memory_store_id"], files))
						: mount,
				),
			)
		: linked
}

const stepWithReferences = (
	step: Schema.JsonObject,
	files: ReadonlyMap<string, Exported>,
): Schema.JsonObject => {
	const { do: action, branches } = step
	const child = (value: Schema.JsonObject) =>
		withField(value, "automation_id", idReference(value["automation_id"], files))
	switch (step["type"]) {
		case "run":
			return child(step)
		case "parallel":
			return isJsonObject(branches)
				? withField(
						step,
						"branches",
						Object.fromEntries(
							Object.entries(branches).map(([name, branch]) => [
								name,
								isJsonObject(branch) ? child(branch) : branch,
							]),
						),
					)
				: step
		case "agent":
		case "batch": {
			const linked = withField(
				withField(step, "agent", agentReference(step["agent"], files)),
				"environment_id",
				idReference(step["environment_id"], files),
			)
			return step["type"] === "agent" ? withAttachmentFiles(linked, files) : linked
		}
		case "memory":
			return withField(step, "memory_store_id", idReference(step["memory_store_id"], files))
		case "sessions":
			return withField(step, "agent_id", idReference(step["agent_id"], files))
		case "consolidate":
			return withField(
				withField(step, "agent_id", idReference(step["agent_id"], files)),
				"memory_store_id",
				idReference(step["memory_store_id"], files),
			)
		case "each":
			return isJsonObject(action) ? withField(step, "do", stepWithReferences(action, files)) : step
		default:
			return step
	}
}

const listedSubagent = (entry: Schema.Json, files: ReadonlyMap<string, Exported>): Schema.Json => {
	const file =
		isJsonObject(entry) && typeof entry["agent_id"] === "string"
			? files.get(entry["agent_id"])
			: undefined
	if (!isJsonObject(entry) || file === undefined) {
		return entry
	}
	const { version } = entry
	return Object.fromEntries([
		...Object.entries(entry).filter(([key]) => key !== "version" || version !== file.version),
		["agent_id", file.reference],
	])
}

/** An agent that names its exported subagents by their files. */
const withSubagentFiles = (
	body: Schema.JsonObject,
	files: ReadonlyMap<string, Exported>,
): Schema.JsonObject => {
	const { subagents } = body
	return isJsonObject(subagents) && isJsonArray(subagents["agents"])
		? withField(
				body,
				"subagents",
				withField(
					subagents,
					"agents",
					subagents["agents"].map((entry) => listedSubagent(entry, files)),
				),
			)
		: body
}

/** A definition that names the exported resources by their files, so the project applies as one. */
const withFileReferences = (
	kind: ResourceKind,
	body: Schema.JsonObject,
	files: ReadonlyMap<string, Exported>,
): Schema.JsonObject => {
	if (kind === "budget") {
		return withField(body, "scope_resource_id", idReference(body["scope_resource_id"], files))
	}
	if (kind === "webhook") {
		const { filters } = body
		return isJsonObject(filters)
			? withField(
					body,
					"filters",
					Object.fromEntries(
						Object.entries(filters).map(([key, ids]) => [
							key,
							isJsonArray(ids) ? ids.map((id) => idReference(id, files) ?? id) : ids,
						]),
					),
				)
			: body
	}
	if (kind === "agent") {
		const linked = withSubagentFiles(body, files)
		const stores = linked["memory_stores"]
		return isJsonArray(stores)
			? withField(
					linked,
					"memory_stores",
					stores.map((mount) =>
						isJsonObject(mount) && mount["type"] === "memory_store"
							? withField(mount, "memory_store_id", idReference(mount["memory_store_id"], files))
							: mount,
					),
				)
			: linked
	}
	if (kind !== "automation") {
		return body
	}
	const { agent, environment_id, nodes } = body
	const linked = [
		["agent", agentReference(agent, files)],
		["environment_id", idReference(environment_id, files)],
		[
			"nodes",
			isJsonObject(nodes)
				? Object.fromEntries(
						Object.entries(nodes).map(([node, step]) => [
							node,
							isJsonObject(step) ? stepWithReferences(step, files) : step,
						]),
					)
				: nodes,
		],
	] as const
	return linked.reduce<Schema.JsonObject>(
		(object, [field, value]) => withField(object, field, value),
		withAttachmentFiles(body, files),
	)
}

const toJsonObject = Schema.decodeUnknownSync(Schema.JsonObject)

interface ExportedResource {
	readonly file: string
	readonly kind: ResourceKind
	readonly resource: Resource
}

const hasCredentialBindings = ({
	mcp_server_credentials,
	machine_credentials,
}: Partial<Pick<AutomationSessionInputs, "mcp_server_credentials" | "machine_credentials">>) =>
	(mcp_server_credentials?.length ?? 0) > 0 || (machine_credentials?.length ?? 0) > 0

/** What the files cannot carry, or carry in plain text. Names only: a variable's value may be a secret. */
const exportNotes = (resources: ReadonlyArray<ExportedResource>): ReadonlyArray<string> => {
	const names = (kept: (resource: Resource) => boolean) =>
		resources.flatMap(({ resource }) => (kept(resource) ? [nameOf(resource)] : [])).join(", ")
	const stores = names(({ type }) => type === "memory_store")
	const vaults = names(({ type }) => type === "vault")
	const paused = names((resource) => resource.type === "automation" && resource.status === "paused")
	const inactiveHooks = resources.flatMap(({ file, resource }) =>
		resource.type === "webhook" && resource.status !== "active" ? [`./${file}`] : [],
	)
	const profiles: Array<string> = []
	const credentials: Array<string> = []
	const providers: Array<string> = []
	for (const { file, resource } of resources) {
		if (resource.type === "agent" && typeof resource.model.provider_credential_id === "string") {
			providers.push(`./${file}`)
		}
		if (resource.type !== "automation") {
			continue
		}
		if (
			Object.values(resource.nodes).some((node) => {
				const action = node.type === "each" ? node.do : node
				return (
					("provider_credential_id" in action && action.provider_credential_id !== undefined) ||
					("guard" in action && action.guard?.provider_credential_id !== undefined) ||
					(action.type === "agent" && action.criteria?.provider_credential_id !== undefined)
				)
			})
		) {
			providers.push(`./${file}`)
		}
		if (resource.agent?.profile !== undefined) {
			profiles.push(`./${file}`)
		}
		if (
			hasCredentialBindings(resource) ||
			resource.polling?.credential !== undefined ||
			Object.values(resource.nodes).some((node) => {
				const action = node.type === "each" ? node.do : node
				return (
					action.type === "tool" ||
					(action.type === "agent" && hasCredentialBindings(action)) ||
					(action.type === "http" && action.credential !== undefined) ||
					(action.type === "code" && Object.keys(action.tools ?? {}).length > 0)
				)
			})
		) {
			credentials.push(`./${file}`)
		}
	}
	const variables = resources.flatMap(({ file, resource }) => {
		if (resource.type !== "environment") {
			return []
		}
		const { env, setup } = resource.config
		const keys = new Set(
			[env, ...(setup?.steps ?? []).map((step) => step.env)].flatMap((set) =>
				Object.keys(set ?? {}),
			),
		)
		return keys.size === 0 ? [] : [`./${file} (${[...keys].join(", ")})`]
	})
	return [
		...(stores === ""
			? []
			: [
					`Memory Stores are written without their memories: ${stores}. After applying to another workspace, add them with: ${COMMAND} memory-stores:memories create`,
				]),
		...(vaults === ""
			? []
			: [
					`Vaults are written without their credentials: ${vaults}. After applying to another workspace, add them with: ${COMMAND} vaults:credentials create`,
				]),
		...(paused === ""
			? []
			: [
					`Paused Automations are written without the pause: ${paused}. Applying to another workspace creates them active. Pause them there with: ${COMMAND} automations pause`,
				]),
		...(inactiveHooks.length === 0
			? []
			: [
					`Paused or disabled Webhooks are written without their delivery status. Applying to another workspace creates them active. Move these files out of the project before applying to keep deliveries off: ${inactiveHooks.join(", ")}.`,
				]),
		...(profiles.length === 0
			? []
			: [
					`Agent profiles are not exported. Create the named profiles on the destination Agents before applying ${profiles.join(", ")}.`,
				]),
		...(credentials.length === 0
			? []
			: [
					`Before applying to another workspace, replace literal Vault and credential IDs with destination IDs in ${credentials.join(", ")}.`,
				]),
		...(providers.length === 0
			? []
			: [
					`Before applying to another workspace, replace provider credential IDs with destination IDs in ${providers.join(", ")}.`,
				]),
		...(variables.length === 0
			? []
			: [
					`Export writes environment variable values in plain text to these files: ${variables.join(", ")}. Check them before you commit. Keep secrets in a Vault instead.`,
				]),
	]
}

const requireNewProject = (lockFile: string) =>
	Effect.gen(function* () {
		if ((yield* fileType(lockFile)) !== undefined) {
			return yield* usageError(
				`${lockFile} already exists. Export into a folder that has no project yet.`,
			)
		}
	})

const runExport = (options: Command.Command.Config.Infer<typeof flags>) =>
	Effect.gen(function* () {
		const path = yield* Path.Path
		const fs = yield* FileSystem.FileSystem

		if (Option.isSome(options.folder) && Option.isSome(options.path)) {
			return yield* usageError("Give the folder once, as an argument or with --path.")
		}
		const folder = Option.getOrElse(
			Option.orElse(options.folder, () => options.path),
			() => ".",
		)
		const lockFile = path.resolve(folder, projectLockfileName)
		yield* requireNewProject(lockFile)
		const named = Option.match(options.include, {
			onNone: () => exportable,
			onSome: (list) =>
				list
					.split(",")
					.map((entry) => entry.trim())
					.filter((entry) => entry !== ""),
		})
		const unknown = named.filter((entry) => !exportable.some((directory) => directory === entry))
		if (unknown.length > 0) {
			return yield* usageError(
				`--include takes ${exportable.join(", ")}; ${unknown.join(", ")} is not one of them.`,
			)
		}
		const kinds = resourceKinds.filter((kind) => named.includes(directories[kind]))
		const client = yield* getClient
		const { api } = client
		const binding = yield* projectTarget(client)
		const files = new Map<string, Exported>()
		const taken = new Set<string>()
		const resources: Array<ExportedResource> = []
		for (const kind of kinds) {
			for (const resource of yield* listResources(api, kind)) {
				if (resource.archived_at !== null) {
					continue
				}
				const base = slug(nameOf(resource))
				const name =
					base === ""
						? resource.id
						: ([base, `${base}-${resource.id.slice(-8)}`].find(
								(short) => !taken.has(`${kind}/${short}`),
							) ?? `${base}-${resource.id}`)
				taken.add(`${kind}/${name}`)
				const file = `${directories[kind]}/${name}.yaml`
				files.set(resource.id, {
					reference: `../${file}`,
					...(resource.type === "agent" ? { version: resource.version } : {}),
				})
				resources.push({ file, kind, resource })
			}
		}
		const uses = new Map<string, ReadonlyArray<string>>()
		for (const { resource } of resources) {
			if (resource.type === "automation") {
				uses.set(resource.id, automationDependencyIds(resource))
			} else if (resource.type === "agent" && resource.subagents?.agents !== undefined) {
				uses.set(
					resource.id,
					resource.subagents.agents.map(({ agent_id }) => agent_id),
				)
			}
		}
		const notes = [...exportNotes(resources)]
		const planned = resources.map(({ file, kind, resource }): PlannedFile => {
			// Apply needs a creation order. Pinned older versions can form cycles between files.
			const circular = (uses.get(resource.id) ?? []).filter((used) => {
				const reached = new Set([used])
				for (const from of reached) {
					for (const next of uses.get(from) ?? []) {
						reached.add(next)
					}
				}
				return reached.has(resource.id)
			})
			if (kind === "agent" && circular.length > 0) {
				notes.push(
					`./${file} keeps pinned subagent IDs to avoid a file reference cycle. Before applying elsewhere, replace them with subagent IDs and versions from the destination workspace.`,
				)
			}
			const references =
				circular.length === 0
					? files
					: new Map([...files].filter(([other]) => !circular.includes(other)))
			const { body } = remoteBody(resource)
			const document: Schema.JsonObject = Object.fromEntries([
				["type", kind],
				...Object.entries(toJsonObject(body)),
			])
			const contents = stringify(withFileReferences(kind, document, references))
			return { file, contents, entry: { kind, id: resource.id, hash: hashOf(resource) } }
		})
		if (named.includes("channels")) {
			const requirementsOf = channelRequirements(client)

			const channels = yield* listAll((page) =>
				api.inbound_channels.list(pageQuery(page)).pipe(
					Effect.catch((error) => {
						if (
							page === undefined &&
							Option.isNone(options.include) &&
							isApiErrorEnvelope(error) &&
							error.error.type === "service_unavailable"
						) {
							return writeStderrLine(
								"Skipped channels because the service is unavailable. Use --include channels to retry.",
							).pipe(Effect.as({ data: [], next_page: null }))
						}
						return Effect.fail(formatClientError(error))
					}),
				),
			)
			for (const channel of channels) {
				const { credential, id, type, agent_id, environment_id, registration } = channel
				const requirements = yield* requirementsOf(type)
				const unfinished = credential === null && registration?.status === "pending"
				if (unfinished || typeof requirements === "string") {
					yield* writeStderrLine(
						`Skipped channel ${id}: ${unfinished ? "its setup is not finished" : `a project file cannot describe a ${type} channel`}.`,
					)
					continue
				}
				if (credential === null) {
					return yield* usageError(
						`Channel ${id} has no credential reference. Update the server, or use --include to export other resources.`,
					)
				}
				const base = slug(type) || "channel"
				let name = base
				for (let index = 2; taken.has(`channel/${name}`); index++) {
					name = `${base}-${index}`
				}
				taken.add(`channel/${name}`)
				if (channel.has_session_inputs !== false) {
					const note =
						channel.has_session_inputs === true
							? "This file omits mounted resources, shared Vaults or MCP credential bindings. Recreate these settings through the API before moving the channel."
							: "This server cannot report mounted resources, shared Vaults or MCP credential bindings. Check the original channel before copying it."
					yield* writeStderrLine(`./channels/${name}.yaml: ${note}`)
				}
				const prefix = name
					.toUpperCase()
					.replaceAll("-", "_")
					.replace(/^(?=[0-9])/u, "CHANNEL_")
				const sources = {
					token_env: `${prefix}_TOKEN`,
					...(requirements.inputs.includes("signing_secret")
						? { signing_secret_env: `${prefix}_SIGNING_SECRET` }
						: {}),
					...(requirements.inputs.includes("verification_token")
						? { verification_token_env: `${prefix}_VERIFICATION_TOKEN` }
						: {}),
				}
				const contents = stringify({
					channel: type,
					agent: files.get(agent_id)?.reference ?? agent_id,
					environment: files.get(environment_id)?.reference ?? environment_id,
					agent_updates: channel.agent_updates,
					...Object.fromEntries(
						["senders" as const, ...channelSenderSettings, ...channelCreateInputs].flatMap(
							(field) => (channel[field] === undefined ? [] : [[field, channel[field]] as const]),
						),
					),
					...sources,
				})
				planned.push({
					file: `channels/${name}.yaml`,
					contents,
					entry: {
						kind: "channel",
						id,
						hash: channelHash(channel),
						credential,
						external_credential: true,
						...sources,
					},
				})
			}
		}
		const written = yield* withProjectLock(lockFile, (physicalFile) =>
			Effect.gen(function* () {
				yield* requireNewProject(physicalFile)
				const root = path.dirname(physicalFile)
				const rows: Array<{
					readonly file: string
					readonly kind: LockEntry["kind"]
					readonly id: string
				}> = []
				const lock: Record<string, LockEntry> = {}
				for (const { file } of planned) {
					const target = path.join(root, file)
					if ((yield* fileType(target)) !== undefined) {
						return yield* usageError(`${target} already exists. Export into an empty folder.`)
					}
				}
				yield* Effect.forEach(notes, writeStderrLine)
				for (const { file, contents, entry } of planned) {
					const target = path.join(root, file)
					yield* fs
						.makeDirectory(path.dirname(target), { recursive: true })
						.pipe(
							Effect.mapError((error) =>
								usageError(`Could not create ${path.dirname(target)}: ${error.message}`),
							),
						)
					yield* fs
						.writeFileString(target, contents, { flag: "wx" })
						.pipe(
							Effect.mapError((error) => usageError(`Could not write ${target}: ${error.message}`)),
						)
					lock[`./${file}`] = entry
					rows.push({ file: `./${file}`, kind: entry.kind, id: entry.id })
				}
				yield* writeLockfile(physicalFile, { ...binding, resources: lock })
				return rows
			}),
		)
		if (Option.isNone(options.include)) {
			yield* writeStderrLine(
				"Not exported: Artifacts, Files, Eval Sets, Goals and incoming integrations. References to them keep this workspace's IDs.",
			)
		}
		return yield* renderOutput(written)
	})

export const exportCommand = Command.make("export", flags, runExport).pipe(
	Command.withDescription(
		"Write the workspace's Agents, Environments, Automations, Memory Stores, Vaults, Webhooks, Budgets and Channels as the files checkfu apply reads, with a lockfile that matches them. Vault credentials and memories are not written. Then checkfu apply --dry-run reports each one unchanged.",
	),
)
