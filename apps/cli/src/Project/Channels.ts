import {
	channelCreateInputs,
	channelSecretSources,
	channelSenderSettings,
} from "@checkfu/authoring/channel"
import type {
	ChannelLockEntry,
	LockEntry,
	PendingCreate,
	ProjectLockfile,
} from "@checkfu/authoring/lockfile"
import { canonicalProjectJson } from "@checkfu/authoring/project"
import { looksLikeProjectPath } from "@checkfu/authoring/schemas"
import type { InboundChannel } from "@checkfu/sdk/Api"
import type { CredentialId } from "@checkfu/sdk/Schemas"
import { AgentId, EnvironmentId } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import {
	attachChannelToken,
	forgetChannelToken,
	catalogChannels,
	listAll,
	resolveVault,
	storeChannelToken,
	secretEnv,
} from "../ChannelSetup.ts"
import type { CheckfuClient } from "../Client.ts"
import { formatClientError, isApiErrorEnvelope, usageError } from "../Errors.ts"
import type { CliFailure } from "../Errors.ts"
import type { PlanRow } from "./Plan.ts"
import { writeStderrLine } from "../TerminalOutput.ts"
import type { Resource } from "./Resources.ts"
import { hashJson, pageQuery, remoteChanged } from "./Resources.ts"
import type { ProjectChannel } from "./Source.ts"

type Api = CheckfuClient["api"]

/** An agent or environment ID, or the project file whose ID the apply learns when it creates it. */
type Target = { readonly id: string } | { readonly path: string }

interface Requirements {
	readonly name: string
	readonly credential: string
	readonly inputs: ReadonlyArray<string>
	readonly apiSettings: ReadonlySet<string>
}

type ChannelCreate = Extract<PendingCreate, { kind: "channel" }>

const creationHash = (
	source: ProjectChannel,
	requirements: Requirements,
	previous?: ChannelLockEntry,
) =>
	hashJson({
		definition: source.definition,
		previous,
		credential: requirements.credential,
		inputs: requirements.inputs,
		settings: [...requirements.apiSettings].sort(),
	})

export interface PlannedChannel {
	readonly row: PlanRow
	readonly source: ProjectChannel
	readonly requirements: Requirements | undefined
	readonly agent: Target
	readonly environment: Target
	readonly lock: ChannelLockEntry | undefined
	readonly remote: InboundChannel | null
}

interface RemovedChannel {
	readonly row: PlanRow
	readonly lock: ChannelLockEntry
	readonly remote: InboundChannel | null
}

export interface ChannelPlan {
	readonly channels: ReadonlyArray<PlannedChannel>
	readonly removed: ReadonlyArray<RemovedChannel>
}

const unknownInputs =
	"This server cannot report mounted resources, shared Vaults or MCP credential bindings. Replacement drops any of these settings. Upgrade the server and preview again to check."

const anySender = { type: "any" } as const

const channelInputs = [...channelSenderSettings, ...channelCreateInputs] as const

/** What a channel is configured as, without its secrets: what the lock's hash covers. */
const channelState = (channel: InboundChannel) => ({
	type: channel.type,
	agent_id: channel.agent_id,
	environment_id: channel.environment_id,
	senders: channel.senders ?? anySender,
	// "keep" stays out, so the hash of a channel locked before the setting existed still matches.
	...(channel.agent_updates === "keep" ? {} : { agent_updates: channel.agent_updates }),
	...Object.fromEntries(
		channelInputs.flatMap((field) =>
			channel[field] === undefined ? [] : [[field, channel[field]] as const],
		),
	),
})

export const channelHash = (channel: InboundChannel): string => hashJson(channelState(channel))

const same = (left: unknown, right: unknown) =>
	canonicalProjectJson(left) === canonicalProjectJson(right)

export const readChannel = (api: Api, id: string) =>
	api.inbound_channels
		.get({ params: { channel_id: id } })
		.pipe(
			Effect.catch((error) =>
				isApiErrorEnvelope(error) && error.error.type === "not_found_error"
					? Effect.succeed(null)
					: Effect.fail(formatClientError(error)),
			),
		)

/** What a replaced channel takes with it: the new one has another ID, and links and codes belong to the old. */
const lostLinks = (api: Api, id: string) =>
	api.inbound_channels.list_identities({ params: { channel_id: id }, query: { limit: 100 } }).pipe(
		Effect.map(({ data, next_page }) =>
			data.length === 0
				? "Its open pairing codes stop working."
				: `Its ${next_page === null ? "" : "more than "}${data.length} linked ${data.length === 1 ? "sender loses" : "senders lose"} their link and its open pairing codes stop working. Link them again on the new channel.`,
		),
		// The count is only for the reader; a key without the right to read it still applies.
		Effect.orElseSucceed(
			() => "Its linked senders lose their link and its open pairing codes stop working.",
		),
	)

const target = (
	source: ProjectChannel,
	field: "agent" | "environment",
	planned: (path: string) => string | undefined,
): Target | undefined => {
	const path = source.references.find((reference) => reference.field === field)?.target
	if (path !== undefined) {
		const id = planned(path)
		return id === undefined ? { path } : { id }
	}
	const value = source.definition[field]
	return value === undefined || looksLikeProjectPath(value) ? undefined : { id: value }
}

const invalidLiteralTarget = (api: Api, source: ProjectChannel) =>
	Effect.gen(function* () {
		for (const field of ["agent", "environment"] as const) {
			const id = source.definition[field]
			if (id === undefined || source.references.some((reference) => reference.field === field)) {
				continue
			}
			const read =
				field === "agent"
					? api.agents.get({ params: { agent_id: AgentId.make(id) }, query: {} })
					: api.environments.get({ params: { environment_id: EnvironmentId.make(id) } })
			const missing = yield* read.pipe(
				Effect.map((resource: Resource) => resource.archived_at !== null),
				Effect.catch((error) => {
					// A channel writer need not have read access to its targets.
					if (isApiErrorEnvelope(error) && error.error.type === "permission_error") {
						return Effect.succeed(false)
					}
					if (isApiErrorEnvelope(error) && error.error.type === "not_found_error") {
						return Effect.succeed(true)
					}
					return Effect.fail(formatClientError(error))
				}),
			)
			if (missing) {
				return `The ${field} ${id} was not found or is archived. Choose an active ${field} before replacing this channel.`
			}
		}
		return undefined
	})

const missingSecrets = (source: ProjectChannel) =>
	Effect.gen(function* () {
		const unset: Array<string> = []
		for (const field of channelSecretSources) {
			const name = source.definition[field]
			if (name !== undefined && Option.isNone(yield* secretEnv(name))) {
				unset.push(`${name} (${field})`)
			}
		}
		return unset
	})

const unsetReason = (unset: ReadonlyArray<string>) =>
	`${unset.join(" and ")} ${unset.length === 1 ? "is" : "are"} not set. Export the secret in that environment variable and apply again.`

export const channelRequirements = (client: CheckfuClient) => {
	const { api } = client
	const catalog = new Map<string, Requirements | string>()
	let offered: ReadonlyArray<string> | undefined
	return Effect.fnUntraced(function* (type: string) {
		const known = catalog.get(type)
		if (known !== undefined) {
			return known
		}
		const entry = yield* api.catalog_entries
			.get({ params: { catalog_entry_id: type } })
			.pipe(
				Effect.catch((error) =>
					isApiErrorEnvelope(error) && error.error.type === "not_found_error"
						? Effect.succeed(null)
						: Effect.fail(formatClientError(error)),
				),
			)
		let found: Requirements | string
		if (entry === null || !entry.kinds.includes("channel")) {
			offered ??= (yield* catalogChannels(client)).map(({ id }) => id)
			found = `${type} is not a catalog channel. Choose one of: ${offered.join(", ")}.`
		} else if (entry.channel === undefined) {
			found = `${entry.name} channels are not created from a project file. Use the dashboard or the inbound channels API.`
		} else {
			found = {
				name: entry.name,
				credential: entry.channel.credential,
				inputs: entry.channel.inputs,
				apiSettings: new Set((entry.api?.settings ?? []).map(({ id }) => id)),
			}
		}
		catalog.set(type, found)
		return found
	})
}

/** Plans each channel file against its lock entry and the channel the API has. */
export const planChannels = (
	client: CheckfuClient,
	sources: ReadonlyArray<ProjectChannel>,
	missing: ReadonlySet<string>,
	state: ProjectLockfile,
	planned: (path: string) => string | undefined,
	options: { readonly force: boolean; readonly prune: boolean; readonly rotateSecrets: boolean },
) =>
	Effect.gen(function* () {
		const { api } = client
		const requirementsOf = channelRequirements(client)
		const channels: Array<PlannedChannel> = []
		for (const source of sources) {
			const file = source.key
			const { definition } = source
			const entry: LockEntry | undefined = state.resources[file]
			const lock = entry?.kind === "channel" ? entry : undefined
			const agent = target(source, "agent", planned)
			const environment = target(source, "environment", planned)
			const remote = lock === undefined ? null : yield* readChannel(api, lock.id)
			const requirements = yield* requirementsOf(definition.channel)
			const plan = (row: PlanRow): PlannedChannel => ({
				row,
				source,
				requirements: typeof requirements === "string" ? undefined : requirements,
				agent: agent ?? { id: "" },
				environment: environment ?? { id: "" },
				lock,
				remote,
			})
			const blocked = (reason: string, id?: string) =>
				plan({ file, action: "blocked", reason, ...(id === undefined ? {} : { id }) })
			if (entry !== undefined && entry.kind !== "channel") {
				channels.push(blocked(`File changed type from ${entry.kind} to channel.`, entry.id))
				continue
			}
			const pending = state.pending_creates?.[file]
			if (pending !== undefined && pending.kind !== "channel") {
				channels.push(
					blocked(
						"A create is awaiting confirmation. Restore the original definition and its references, then apply it once.",
					),
				)
				continue
			}
			if (typeof requirements === "string") {
				channels.push(blocked(requirements, lock?.id))
				continue
			}
			if (agent === undefined || environment === undefined) {
				channels.push(blocked("The agent or environment reference could not be resolved."))
				continue
			}
			const create = Effect.fnUntraced(function* (row: PlanRow) {
				const needed = requirements.inputs.flatMap((input) => {
					const field =
						input === "signing_secret"
							? "signing_secret_env"
							: input === "verification_token"
								? "verification_token_env"
								: input
					return Object.hasOwn(definition, field) ? [] : [field]
				})
				if (needed.length > 0) {
					return blocked(
						`${requirements.name} also needs ${needed.join(", ")}. Add ${needed.length === 1 ? "it" : "them"} to the file.`,
						lock?.id,
					)
				}
				if (remote !== null) {
					const reason = yield* invalidLiteralTarget(api, source)
					if (reason !== undefined) {
						return blocked(reason, remote.id)
					}
				}
				const unset = yield* missingSecrets(source)
				return unset.length === 0 ? plan(row) : blocked(unsetReason(unset), row.id ?? lock?.id)
			})
			if (pending !== undefined) {
				// A discarded credential was never attached. Execution confirms its removal
				// before issuing new request keys for the corrected file.
				const correcting = pending.vault?.credential?.action === "discard" && remote === null
				const changed =
					pending.hash !== creationHash(source, requirements, lock) ||
					!("id" in agent) ||
					agent.id !== pending.agent_id ||
					!("id" in environment) ||
					environment.id !== pending.environment_id
				if (
					pending.replacing !== lock?.id ||
					(changed && !correcting) ||
					(remote !== null &&
						(remote.has_session_inputs || pending.remote_hash !== channelHash(remote)))
				) {
					channels.push(
						blocked(
							"A channel create is awaiting confirmation. Restore the original definition, channel and references before retrying.",
						),
					)
				} else {
					channels.push(
						yield* create({
							file,
							action: "create",
							reason: correcting
								? "Finish removing the unused credential and retry setup with the current file."
								: "Resume the pending channel setup with its original secrets and request keys.",
						}),
					)
				}
				continue
			}
			if (lock === undefined) {
				channels.push(yield* create({ file, action: "create" }))
				continue
			}
			if (remote === null) {
				channels.push(
					options.force
						? yield* create({
								file,
								action: "create",
								reason: `Replace ${lock.id}, which was revoked outside this project.`,
							})
						: blocked(
								"The channel was revoked or deleted. Use --force to create it again.",
								lock.id,
							),
				)
				continue
			}
			const edited = [
				...(remote.type === definition.channel ? [] : ["channel"]),
				...channelCreateInputs.filter(
					(field) => definition[field] !== undefined && !same(definition[field], remote[field]),
				),
				...channelSecretSources.filter((field) => definition[field] !== lock[field]),
			]
			const rotated = options.rotateSecrets
				? channelSecretSources.filter(
						(field) => definition[field] !== undefined && !edited.includes(field),
					)
				: []
			const replaced = [...edited, ...rotated]
			const changed = [
				...replaced,
				...("path" in agent || agent.id !== remote.agent_id ? ["agent"] : []),
				...("path" in environment || environment.id !== remote.environment_id
					? ["environment"]
					: []),
				...(same(definition.senders ?? anySender, remote.senders ?? anySender) ? [] : ["senders"]),
				...(definition.agent_updates === undefined ||
				definition.agent_updates === remote.agent_updates
					? []
					: ["agent_updates"]),
				...channelSenderSettings.filter(
					(field) => !same(definition[field] ?? null, remote[field] ?? null),
				),
			]
			if (changed.length === 0) {
				channels.push(plan({ file, action: "unchanged", id: remote.id }))
			} else if (channelHash(remote) !== lock.hash && !options.force) {
				channels.push(
					plan({
						file,
						action: "blocked",
						id: remote.id,
						reason: remoteChanged(changed),
						fields: changed,
					}),
				)
			} else if (replaced.length > 0 && remote.has_session_inputs) {
				channels.push(
					blocked(
						`Cannot replace ${remote.id}. Its mounted resources, shared Vaults or MCP credential bindings cannot be copied from a channel file. Keep the existing channel or recreate its settings through the API.`,
						remote.id,
					),
				)
			} else if (replaced.length > 0) {
				channels.push(
					yield* create({
						file,
						action: "create",
						fields: changed,
						reason: `Replace ${remote.id}: ${
							edited.length > 0
								? `${edited.join(", ")} can only be set when a channel is created`
								: "--rotate-secrets stores its secrets again"
						}, so the channel is revoked and created again with a new receiver URL. ${yield* lostLinks(api, remote.id)}${remote.has_session_inputs === undefined ? " " + unknownInputs : ""}`,
					}),
				)
			} else {
				channels.push(plan({ file, action: "update", id: remote.id, fields: changed }))
			}
		}

		const removed: Array<RemovedChannel> = []
		for (const file of missing) {
			const lock = state.resources[file]
			if (lock?.kind !== "channel") {
				continue
			}
			if (state.pending_creates?.[file] !== undefined) {
				removed.push({
					row: {
						file,
						action: "blocked",
						reason:
							"A channel create is awaiting confirmation. Restore its file and apply it once.",
					},
					lock,
					remote: null,
				})
				continue
			}
			if (!options.prune) {
				removed.push({
					row: {
						file,
						action: "skipped",
						id: lock.id,
						reason: "Source file is missing. Use --prune to revoke the channel.",
					},
					lock,
					remote: null,
				})
				continue
			}
			const remote = yield* readChannel(api, lock.id)
			removed.push({
				row:
					remote === null
						? { file, action: "forget", id: lock.id }
						: channelHash(remote) !== lock.hash && !options.force
							? {
									file,
									action: "blocked",
									id: lock.id,
									reason: "Remote configuration changed. Use --force with --prune to revoke it.",
								}
							: { file, action: "revoke", id: lock.id },
				lock,
				remote,
			})
		}
		return { channels, removed } satisfies ChannelPlan
	})

/** Every channel of the workspace, or why they could not be read. A deployment with channels switched off has none to keep. */
const workspaceChannels = (api: Api) =>
	listAll<InboundChannel>((page) =>
		api.inbound_channels.list(pageQuery(page)).pipe(Effect.mapError(formatClientError)),
	).pipe(
		Effect.catch(({ message }) =>
			api.auth.capabilities().pipe(
				Effect.map(({ capabilities }) => (capabilities.includes("channels") ? message : [])),
				Effect.orElseSucceed(() => message),
			),
		),
	)

/**
 * The archives that would leave a channel of the workspace answering with an archived agent or
 * environment, by the file of the resource being archived, with the channels that still use it.
 * `unread` says why the channels outside the project are not known.
 */
export const channelDependents = (
	api: Api,
	plan: ChannelPlan,
	state: ProjectLockfile,
	archived: ReadonlyMap<string, string>,
) =>
	Effect.gen(function* () {
		const dependents = new Map<string, Set<string>>()
		if (archived.size === 0) {
			return { dependents, unread: undefined }
		}
		const uses = (label: string, ids: ReadonlyArray<string>) => {
			for (const id of ids) {
				const file = archived.get(id)
				if (file !== undefined) {
					const set = dependents.get(file) ?? new Set<string>()
					set.add(label)
					dependents.set(file, set)
				}
			}
		}
		for (const [file, pending] of Object.entries(state.pending_creates ?? {})) {
			if (pending.kind === "channel" && pending.vault?.credential?.action !== "discard") {
				uses(file, [
					pending.agent_id,
					pending.environment_id,
					...(pending.vault === undefined ? [] : [pending.vault.id]),
				])
			}
		}
		const planned = new Set<string>()
		for (const { row, agent, environment, remote } of plan.channels) {
			planned.add(row.file)
			if (row.action === "blocked" && remote !== null) {
				uses(row.file, [remote.agent_id, remote.environment_id])
			} else if (row.action !== "blocked") {
				uses(row.file, [
					...("id" in agent ? [agent.id] : []),
					...("id" in environment ? [environment.id] : []),
				])
			}
		}
		for (const { row, remote } of plan.removed) {
			planned.add(row.file)
			if (remote !== null && row.action !== "revoke") {
				uses(row.file, [remote.agent_id, remote.environment_id])
			}
		}
		const tracked = new Map(
			Object.entries(state.resources).flatMap(([file, entry]) =>
				entry.kind === "channel" ? [[entry.id, file] as const] : [],
			),
		)
		const listed = yield* workspaceChannels(api)
		const inspected = new Set<string>()
		for (const { id, agent_id, environment_id } of typeof listed === "string" ? [] : listed) {
			inspected.add(id)
			const file = tracked.get(id)
			if (file === undefined || !planned.has(file)) {
				uses(file ?? id, [agent_id, environment_id])
			}
		}
		// A known channel outside the selection can be retrieved when the listing does not have it.
		for (const [file, entry] of Object.entries(state.resources)) {
			if (entry.kind === "channel" && !planned.has(file) && !inspected.has(entry.id)) {
				const remote = yield* readChannel(api, entry.id)
				if (remote !== null) {
					uses(file, [remote.agent_id, remote.environment_id])
				}
			}
		}
		return { dependents, unread: typeof listed === "string" ? listed : undefined }
	})

const targetValue = (value: Target) => ("id" in value ? value.id : value.path)

const resolveTarget = (
	applied: (path: string) => string | undefined,
	file: string,
	value: Target,
) =>
	"id" in value
		? Effect.succeed(value.id)
		: Effect.fromNullishOr(applied(value.path)).pipe(
				Effect.mapError(() => usageError(`${file}: no applied ID for ${value.path}.`)),
			)

export const detailedChannelPlan = (plan: ChannelPlan) => [
	...plan.channels.map(({ row, source, remote, agent, environment }) => {
		if (row.action === "create") {
			return { ...row, configuration: source.document }
		}
		if (row.action !== "update" || remote === null) {
			return row
		}
		const { definition } = source
		const values = {
			agent: { from: remote.agent_id, to: targetValue(agent) },
			environment: { from: remote.environment_id, to: targetValue(environment) },
			senders: { from: remote.senders ?? anySender, to: definition.senders ?? anySender },
			agent_updates: { from: remote.agent_updates, to: definition.agent_updates },
			sender_vaults: {
				from: remote.sender_vaults ?? null,
				to: definition.sender_vaults ?? null,
			},
			connection_requests: {
				from: remote.connection_requests ?? null,
				to: definition.connection_requests ?? null,
			},
		}
		return {
			...row,
			changes: Object.fromEntries(
				Object.entries(values).filter(([field]) => row.fields?.includes(field) === true),
			),
		}
	}),
	...plan.removed.map(({ row }) => row),
]

interface ChannelSetup {
	readonly file: string
	readonly name: string
	readonly channel: InboundChannel
}

const readSecret = (source: ProjectChannel, field: (typeof channelSecretSources)[number]) =>
	Effect.gen(function* () {
		const name = source.definition[field]
		if (name === undefined) {
			return undefined
		}
		const value = yield* secretEnv(name)
		if (Option.isNone(value)) {
			return yield* usageError(`${source.key}: ${unsetReason([`${name} (${field})`])}`)
		}
		return value.value
	})

/**
 * Applies the channel plan: updates in place, creates with a freshly stored token, and revokes a
 * replaced or removed channel before its token is deleted. The lock is saved after each step.
 */
export const executeChannels = <R>(
	client: CheckfuClient,
	plan: ChannelPlan,
	applied: (path: string) => string | undefined,
	lock: {
		readonly resources: Record<string, LockEntry>
		readonly pendingCreates: Record<string, PendingCreate>
		readonly save: Effect.Effect<void, CliFailure, R>
	},
) =>
	Effect.gen(function* () {
		const { api } = client
		const rows: Array<PlanRow> = []
		const setups: Array<ChannelSetup> = []
		const latest = Effect.fnUntraced(function* (file: string, remote: InboundChannel) {
			const current = yield* readChannel(api, remote.id)
			if (
				current !== null &&
				(channelHash(current) !== channelHash(remote) ||
					current.has_session_inputs !== remote.has_session_inputs)
			) {
				return yield* usageError(`${file}: the channel changed after planning. Run apply again.`)
			}
			return current
		})
		const revoke = Effect.fnUntraced(function* (
			file: string,
			entry: ChannelLockEntry,
			remote: InboundChannel | null,
		) {
			if (remote !== null && (yield* latest(file, remote)) !== null) {
				yield* api.inbound_channels
					.revoke({ params: { channel_id: remote.id } })
					.pipe(
						Effect.catch((error) =>
							isApiErrorEnvelope(error) && error.error.type === "not_found_error"
								? Effect.void
								: Effect.fail(formatClientError(error)),
						),
					)
			}
			// The token stays usable until the channel that registered it is gone.
			if (!entry.external_credential) {
				yield* forgetChannelToken(client, entry.credential.vault_id, entry.credential.credential_id)
			}
			if (lock.pendingCreates[file] === undefined) {
				delete lock.resources[file]
				yield* lock.save
			}
		})

		for (const planned of plan.channels) {
			const { row, source, requirements, remote } = planned
			const file = row.file
			const { definition } = source
			if (row.action === "blocked" || requirements === undefined) {
				return yield* usageError(`${file}: ${row.reason ?? "the channel cannot be applied."}`)
			}
			const agentId = yield* resolveTarget(applied, file, planned.agent)
			const environmentId = yield* resolveTarget(applied, file, planned.environment)
			let channel: InboundChannel
			if (row.action !== "create") {
				if (remote === null) {
					return yield* usageError(`${file}: the plan has no channel to update.`)
				}
				const current = row.action === "update" ? yield* latest(file, remote) : remote
				if (current === null) {
					return yield* usageError(
						`${file}: the channel was revoked after planning. Run apply again.`,
					)
				}
				channel =
					row.action === "unchanged"
						? remote
						: yield* api.inbound_channels
								.update({
									params: { channel_id: remote.id },
									payload: {
										...(agentId === remote.agent_id ? {} : { agent_id: AgentId.make(agentId) }),
										...(environmentId === remote.environment_id
											? {}
											: { environment_id: EnvironmentId.make(environmentId) }),
										...(row.fields?.includes("senders") === true
											? { senders: definition.senders ?? anySender }
											: {}),
										...(row.fields?.includes("agent_updates") === true &&
										definition.agent_updates !== undefined
											? { agent_updates: definition.agent_updates }
											: {}),
										...(row.fields?.includes("sender_vaults") === true
											? { sender_vaults: definition.sender_vaults ?? null }
											: {}),
										...(row.fields?.includes("connection_requests") === true
											? { connection_requests: definition.connection_requests ?? null }
											: {}),
									},
								})
								.pipe(Effect.mapError(formatClientError))
			} else {
				if (remote !== null && remote.has_session_inputs === undefined) {
					yield* writeStderrLine(`${file}: ${unknownInputs}`)
				}
				const token = yield* readSecret(source, "token_env")
				const signingSecret = yield* readSecret(source, "signing_secret_env")
				const verificationToken = yield* readSecret(source, "verification_token_env")
				if (token === undefined) {
					return yield* usageError(`${file}: name the bot token's variable with token_env.`)
				}
				const previous = lock.pendingCreates[file]
				const saved = previous?.kind === "channel" ? previous : undefined
				const pending = saved?.vault?.credential?.action === "discard" ? undefined : saved
				if (saved?.vault?.credential?.action === "discard") {
					yield* forgetChannelToken(client, saved.vault.id, saved.vault.credential.id)
				}
				const agentUpdates =
					definition.agent_updates ?? saved?.agent_updates ?? remote?.agent_updates
				const request: ChannelCreate = pending ?? {
					kind: "channel",
					key: yield* client.generateIdempotencyKey,
					credential_key: yield* client.generateIdempotencyKey,
					...(saved?.vault === undefined ? {} : { vault: { id: saved.vault.id } }),
					hash: creationHash(source, requirements, planned.lock),
					agent_id: AgentId.make(agentId),
					environment_id: EnvironmentId.make(environmentId),
					...(agentUpdates === undefined ? {} : { agent_updates: agentUpdates }),
					...(planned.lock === undefined ? {} : { replacing: planned.lock.id }),
					...(remote === null ? {} : { remote_hash: channelHash(remote) }),
				}
				if (pending === undefined) {
					lock.pendingCreates[file] = request
					yield* lock.save
				}
				const clear = Effect.gen(function* () {
					// A lost revoke reply can leave only the pending entry to authorize replacement
					// and carry the old channel's update policy into the next apply.
					if (planned.lock !== undefined && (yield* readChannel(api, planned.lock.id)) === null) {
						return
					}
					delete lock.pendingCreates[file]
					yield* lock.save
				})
				const settings = definition.settings ?? {}
				const credentialSettings = Object.fromEntries(
					Object.entries(settings).filter(([id]) => requirements.apiSettings.has(id)),
				)
				const vaultId =
					request.vault?.id ?? (yield* resolveVault(client, undefined, request.key + "_vault"))
				if (request.vault === undefined) {
					lock.pendingCreates[file] = { ...request, vault: { id: vaultId } }
					yield* lock.save
				}
				const saveCredential = (action: "attach" | "discard", id: CredentialId) =>
					Effect.suspend(() => {
						lock.pendingCreates[file] = {
							...request,
							vault: { id: vaultId, credential: { action, id } },
						}
						return lock.save
					})
				const acquire = storeChannelToken(client, {
					key: request.credential_key,
					...(pending?.vault === undefined ? { onRejected: clear } : {}),
					name: requirements.name,
					service: definition.channel,
					credential: requirements.credential,
					vaultId,
					token,
					settings: credentialSettings,
					whenRefused: `${file}: the token in ${definition.token_env} was not stored. Copy it again from ${requirements.name} and apply again.`,
				}).pipe(
					Effect.tap((id) => {
						const stored = pending?.vault?.credential
						if (stored === undefined) {
							return saveCredential("attach", id)
						}
						return stored.id === id
							? Effect.void
							: Effect.fail(
									usageError(
										`${file}: The original credential could not be confirmed. Check the pending create before retrying.`,
									),
								)
					}),
				)
				const keyed = { headers: { "idempotency-key": request.key } }
				const { channel: created, credential } = yield* attachChannelToken(
					client,
					vaultId,
					acquire,
					(credentialId) =>
						api.inbound_channels.create({
							...keyed,
							payload: {
								type: definition.channel,
								agent_id: request.agent_id,
								environment_id: request.environment_id,
								credential: { vault_id: vaultId, credential_id: credentialId },
								...(agentUpdates === undefined ? {} : { agent_updates: agentUpdates }),
								...(definition.senders === undefined ? {} : { senders: definition.senders }),
								...Object.fromEntries(
									channelInputs
										.filter((field) => field !== "settings")
										.flatMap((field) =>
											definition[field] === undefined ? [] : [[field, definition[field]] as const],
										),
								),
								...(definition.settings !== undefined && requirements.inputs.includes("settings")
									? { settings: definition.settings }
									: {}),
								...(signingSecret === undefined ? {} : { signing_secret: signingSecret }),
								...(verificationToken === undefined
									? {}
									: { verification_token: verificationToken }),
							},
						}),
					() => `${file}: fix the field named above and apply again.`,
					planned.lock === undefined ? Effect.void : revoke(file, planned.lock, remote),
					{
						replay: pending?.vault?.credential !== undefined,
						discard: (id) =>
							Effect.gen(function* () {
								// Once deleted, replay of this credential key returns a tombstone.
								yield* saveCredential("discard", id)
								yield* forgetChannelToken(client, vaultId, id)
								yield* clear
							}),
					},
				)
				channel = created
				delete lock.pendingCreates[file]
				lock.resources[file] = {
					kind: "channel",
					id: created.id,
					hash: channelHash(created),
					credential,
					token_env: definition.token_env,
					...(definition.signing_secret_env === undefined
						? {}
						: { signing_secret_env: definition.signing_secret_env }),
					...(definition.verification_token_env === undefined
						? {}
						: { verification_token_env: definition.verification_token_env }),
				}
				yield* lock.save
			}
			const entry = lock.resources[file]
			if (entry?.kind === "channel" && entry.hash !== channelHash(channel)) {
				lock.resources[file] = { ...entry, hash: channelHash(channel) }
				yield* lock.save
			}
			rows.push({ ...row, id: channel.id })
			if (
				row.action !== "unchanged" ||
				(channel.setup?.steps.length ?? 0) > 0 ||
				channel.registration?.status === "failed"
			) {
				setups.push({ file, name: requirements.name, channel })
			}
		}

		for (const { row, lock: entry, remote } of plan.removed) {
			if (row.action === "blocked") {
				return yield* usageError(`${row.file}: ${row.reason ?? "the channel cannot be revoked."}`)
			}
			if (row.action === "revoke" || row.action === "forget") {
				yield* revoke(row.file, entry, row.action === "revoke" ? remote : null)
			}
			rows.push(row)
		}
		return { rows, setups }
	})
