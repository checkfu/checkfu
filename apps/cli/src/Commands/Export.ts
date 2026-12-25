import { channelCreateInputs, channelSenderSettings } from "@checkfu/authoring/channel"
import { projectLockfileName } from "@checkfu/authoring/lockfile"
import type { LockEntry } from "@checkfu/authoring/lockfile"
import { resourceKinds } from "@checkfu/authoring/project"
import type { ResourceKind } from "@checkfu/authoring/project"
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
import type { CheckfuClient } from "../Client.ts"
import { formatClientError, isApiErrorEnvelope, usageError } from "../Errors.ts"
import { channelHash, channelRequirements } from "../Project/Channels.ts"
import { withProjectLock, writeLockfile } from "../Project/Lockfile.ts"
import { hashOf } from "../Project/Plan.ts"
import { automationDependencyIds, liveWebhook, remoteBody } from "../Project/Resources.ts"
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

const pageQuery = (page: string | undefined) => ({
	query: { limit: 100, ...(page === undefined ? {} : { page }) },
})

const listResources = (api: CheckfuClient["api"], kind: ResourceKind) => {
	switch (kind) {
		case "agent":
			return listAll<Resource>((page) =>
				api.agents.list(pageQuery(page)).pipe(Effect.mapError(formatClientError)),
			)
		case "environment":
			return listAll<Resource>((page) =>
				api.environments.list(pageQuery(page)).pipe(Effect.mapError(formatClientError)),
			)
		case "automation":
			return listAll<Resource>((page) =>
				api.automations.list(pageQuery(page)).pipe(Effect.mapError(formatClientError)),
			)
		case "memory_store":
			return listAll<Resource>((page) =>
				api.memory_stores.list(pageQuery(page)).pipe(Effect.mapError(formatClientError)),
			)
		case "vault":
			return listAll<Resource>((page) =>
				api.vaults.list(pageQuery(page)).pipe(Effect.mapError(formatClientError)),
			)
		case "webhook":
			return listAll<Resource>((page) =>
				api.webhooks.list(pageQuery(page)).pipe(
					Effect.mapBoth({
						onSuccess: ({ data, ...rest }) => ({ ...rest, data: data.map(liveWebhook) }),
						onFailure: formatClientError,
					}),
				),
			)
		case "budget":
			// A session's budget ends with its session, so no project declares it.
			return listAll<Resource>((page) =>
				api.budgets.list(pageQuery(page)).pipe(Effect.mapError(formatClientError)),
			).pipe(
				Effect.map((budgets) =>
					budgets.filter((budget) => budget.type !== "budget" || budget.scope_kind !== "session"),
				),
			)
	}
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
		case "batch":
			return withField(step, "agent", agentReference(step["agent"], files))
		case "memory":
			return withField(step, "memory_store_id", idReference(step["memory_store_id"], files))
		case "sessions":
			return withField(step, "agent_id", idReference(step["agent_id"], files))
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
	const { agent, environment_id, vault_ids, resources, nodes } = body
	const linked = [
		["agent", agentReference(agent, files)],
		["environment_id", idReference(environment_id, files)],
		[
			"vault_ids",
			isJsonArray(vault_ids) ? vault_ids.map((id) => idReference(id, files) ?? id) : vault_ids,
		],
		[
			"resources",
			isJsonArray(resources)
				? resources.map((mount) =>
						isJsonObject(mount) && mount["type"] === "memory_store"
							? withField(mount, "memory_store_id", idReference(mount["memory_store_id"], files))
							: mount,
					)
				: resources,
		],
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
		body,
	)
}

const toJsonObject = Schema.decodeUnknownSync(Schema.JsonObject)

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
		const { api, baseUrl } = client
		const files = new Map<string, Exported>()
		const taken = new Set<string>()
		const resources: Array<{
			readonly file: string
			readonly kind: ResourceKind
			readonly resource: Resource
		}> = []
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
		const uses = new Map<string, ReadonlyArray<string>>(
			resources.flatMap(({ resource }) =>
				resource.type === "automation"
					? [[resource.id, automationDependencyIds(resource)] as const]
					: [],
			),
		)
		// apply creates a named file first, so automations that start each other keep their IDs.
		const filesFor = (id: string) => {
			const circular = (uses.get(id) ?? []).filter((used) => {
				const reached = new Set([used])
				for (const from of reached) {
					for (const next of uses.get(from) ?? []) {
						reached.add(next)
					}
				}
				return reached.has(id)
			})
			return circular.length === 0
				? files
				: new Map([...files].filter(([other]) => !circular.includes(other)))
		}
		const planned = resources.map(({ file, kind, resource }): PlannedFile => {
			const { body } = remoteBody(resource)
			const document: Schema.JsonObject = Object.fromEntries([
				["type", kind],
				...Object.entries(toJsonObject(body)),
			])
			const contents = stringify(withFileReferences(kind, document, filesFor(resource.id)))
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
				const { credential, id, type, agent_id, environment_id } = channel
				if (credential === null) {
					return yield* usageError(
						`Channel ${id} has no credential reference. Finish setup or update the server, or use --include to export other resources.`,
					)
				}
				const requirements = yield* requirementsOf(type)
				if (typeof requirements === "string") {
					return yield* usageError(requirements)
				}
				const base = slug(type) || "channel"
				let name = base
				for (let index = 2; taken.has(`channel/${name}`); index++) {
					name = `${base}-${index}`
				}
				taken.add(`channel/${name}`)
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
				yield* writeLockfile(physicalFile, { version: 1, base_url: baseUrl, resources: lock })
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
		"Write the workspace's Agents, Environments, Automations, Memory Stores, Vaults, Webhooks, Budgets and Channels as the files checkfu apply reads, with a lockfile that matches them. Secrets are never written. Then checkfu apply --dry-run reports each one unchanged.",
	),
)
