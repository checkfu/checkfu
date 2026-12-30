import type { LockEntry, PendingCreate, ProjectLockfile } from "@checkfu/authoring/lockfile"
import { ERROR_CODES } from "@checkfu/sdk"
import * as Effect from "effect/Effect"
import * as Schedule from "effect/Schedule"
import type { CheckfuClient } from "../Client.ts"
import {
	apiErrorStatus,
	CliFailure,
	formatClientError,
	isApiErrorEnvelope,
	usageError,
} from "../Errors.ts"
import { executeChannels } from "./Channels.ts"
import { writeLockfile } from "./Lockfile.ts"
import { hashOf, lockHashOf, pendingDefinition } from "./Plan.ts"
import type { PlanRow, ProjectPlan } from "./Plan.ts"
import {
	archiveResource,
	confirmResource,
	confirmCreateReplay,
	createResource,
	fingerprint,
	matchesConfiguration,
	readRemote,
	resourceRevision,
	updateResource,
} from "./Resources.ts"
import type { Resource } from "./Resources.ts"
import { withReferenceIds } from "./Source.ts"
import type { AppliedReference, Definition, ProjectResource } from "./Source.ts"

const isCapacityRejection = (error: unknown): boolean =>
	isApiErrorEnvelope(error) &&
	error.error.type === "rate_limit_error" &&
	error.error.code === ERROR_CODES.automationCapacityReached

const isRejectedCreate = (error: unknown, fresh: boolean): boolean =>
	isCapacityRejection(error) ||
	(isApiErrorEnvelope(error) &&
		(((error.error.type === "not_found_error" || error.error.type === "conflict_error") &&
			error.error.code === ERROR_CODES.automationReferenceUnavailable) ||
			(fresh &&
				error.error.type === "conflict_error" &&
				error.error.code === ERROR_CODES.automationMemoryStoreArchived) ||
			(error.error.type === "invalid_request_error" &&
				(error.error.code === ERROR_CODES.agentModelUnavailable ||
					error.error.code === ERROR_CODES.automationScheduleUnusable)) ||
			(fresh && [400, 401, 404, 413, 415].includes(apiErrorStatus(error)))))

const matchesDefinition = (desired: Definition) => (resource: Resource) =>
	resource.archived_at === null && matchesConfiguration(resource, desired)

const pendingCreate = Effect.fnUntraced(function* (
	source: ProjectResource,
	definition: Definition,
	key: string,
	hash: string,
	lookup: (path: string) => AppliedReference | undefined,
): Effect.fn.Return<PendingCreate, ReturnType<typeof usageError>> {
	if (definition.kind === "webhook" || definition.kind === "budget") {
		const attachments: Record<string, string> = {}
		for (const { target } of source.references) {
			const match = lookup(target)
			if (match === undefined) {
				return yield* usageError(`${source.key}: no applied ID for ${target}.`)
			}
			attachments[target] = match.id
		}
		return {
			kind: definition.kind,
			key,
			hash,
			dependencies: Object.keys(attachments).length === 0 ? {} : { attachments },
		}
	}
	if (definition.kind === "agent") {
		const subagents: Record<string, { readonly id: string; readonly version: number }> = {}
		const attachments: Record<string, string> = {}
		for (const { field, target } of source.references) {
			const match = lookup(target)
			if (field === "memory_stores") {
				if (match === undefined) {
					return yield* usageError(`${source.key}: no applied ID for ${target}.`)
				}
				attachments[target] = match.id
			} else {
				if (match?.version === undefined) {
					return yield* usageError(`A subagent has no applied Agent version for ${target}.`)
				}
				subagents[target] = { id: match.id, version: match.version }
			}
		}
		return {
			kind: "agent",
			key,
			hash,
			...(source.references.length === 0
				? {}
				: {
						dependencies: {
							subagents,
							...(Object.keys(attachments).length === 0 ? {} : { attachments }),
						},
					}),
		}
	}
	if (definition.kind !== "automation") {
		return { kind: definition.kind, key, hash }
	}
	const { agent, environment_id } = definition.body
	const agentPath = source.references.find(({ field }) => field === "agent")?.target
	const environmentPath = source.references.find(({ field }) => field === "environment_id")?.target
	const binding = agentPath === undefined ? {} : { path: agentPath }
	const pin =
		typeof agent !== "object"
			? undefined
			: agent.profile !== undefined
				? { ...binding, id: agent.id, profile: agent.profile }
				: agent.version !== undefined
					? { ...binding, id: agent.id, version: agent.version }
					: undefined
	if (agent !== undefined && pin === undefined) {
		return yield* usageError("Pin the Automation's default Agent before applying.")
	}
	const attachments: Record<string, string> = {}
	const nodeAgents: Record<string, { readonly id: string; readonly version: number }> = {}
	for (const ref of source.references) {
		if (ref.field === "node_agent") {
			const match = lookup(ref.target)
			if (match?.version === undefined) {
				return yield* usageError(
					`An automation step has no applied Agent version for ${ref.target}.`,
				)
			}
			nodeAgents[ref.target] = { id: match.id, version: match.version }
		} else if (
			ref.field === "resources" ||
			ref.field === "vault_ids" ||
			ref.field === "node_resource"
		) {
			const match = lookup(ref.target)
			if (match === undefined) {
				return yield* usageError(`An automation attachment has no applied ID for ${ref.target}.`)
			}
			attachments[ref.target] = match.id
		}
	}
	return {
		kind: "automation",
		key,
		hash,
		dependencies: {
			...(Object.keys(attachments).length > 0 ? { attachments } : {}),
			...(Object.keys(nodeAgents).length > 0 ? { node_agents: nodeAgents } : {}),
			...(pin === undefined ? {} : { agent: pin }),
			...(environment_id === undefined
				? {}
				: {
						environment_id: {
							id: environment_id,
							...(environmentPath === undefined ? {} : { path: environmentPath }),
						},
					}),
		},
	}
})

export const executePlan = (
	client: CheckfuClient,
	lockFile: string,
	original: ProjectLockfile,
	plan: ProjectPlan,
) =>
	Effect.gen(function* () {
		const { api } = client
		const resources = { ...original.resources }
		const pendingCreates = { ...original.pending_creates }
		const save = Effect.suspend(() =>
			writeLockfile(lockFile, { ...original, resources, pending_creates: pendingCreates }),
		)

		const results: Array<PlanRow> = []
		const refusedIn = (file: string) => (error: CliFailure) => {
			const before = results.flatMap(({ action, file: done }) =>
				action === "unchanged" ? [] : [done],
			)
			return new CliFailure({
				message: `${file}: ${error.message} ${before.length === 0 ? "Nothing was applied before it." : `Applied before it: ${before.join(", ")}.`}`,
				exitCode: error.exitCode,
			})
		}

		const verifyUnchanged = Effect.fnUntraced(function* (file: string, current: Resource) {
			const latest = yield* readRemote(api, current.type, current.id)
			if (
				latest !== null &&
				latest.archived_at === null &&
				(resourceRevision(latest) !== resourceRevision(current) ||
					hashOf(latest) !== hashOf(current))
			) {
				return yield* usageError(`${file}: the resource changed after planning. Run apply again.`)
			}
			return latest?.archived_at === null ? latest : null
		})

		const reconcile = Effect.fnUntraced(function* (
			file: string,
			desired: Definition,
			current: Resource,
		) {
			const matches = matchesDefinition(desired)
			if (matches(current)) {
				return current
			}
			const latest = yield* verifyUnchanged(file, current)
			if (latest === null) {
				return yield* usageError(
					`${file}: the resource was archived or deleted after planning. Run apply again.`,
				)
			}
			const updated = yield* updateResource(api, desired, latest).pipe(
				Effect.mapError(refusedIn(file)),
			)
			return yield* confirmResource(updated, matches)
		})

		const remaining = new Set(plan.removed)
		const remove = Effect.fnUntraced(function* (item: (typeof plan.removed)[number]) {
			const { row, remote } = item
			if (row.action !== "skipped") {
				if (remote !== null) {
					const latest = yield* verifyUnchanged(row.file, remote)
					if (latest !== null) {
						const result = yield* archiveResource(api, latest)
						yield* confirmResource(result, (resource) => resource.archived_at !== null)
					}
				}
				delete resources[row.file]
				yield* save
			}
			remaining.delete(item)
		})

		const applied = new Map<string, AppliedReference & { readonly resource: Resource }>()
		for (const {
			row,
			source,
			current,
			desired: planned,
			selectedAgent,
			deferredReferences,
			pending,
		} of plan.resources) {
			const file = row.file
			const targets = new Set(source.references.map(({ target }) => target))
			if (selectedAgent !== undefined) {
				const confirmed = applied.get(selectedAgent)
				const agent = planned.kind === "automation" ? planned.body.agent : undefined
				if (
					typeof agent !== "object" ||
					confirmed?.id !== agent.id ||
					confirmed.version !== agent.version
				) {
					return yield* usageError(
						`${selectedAgent}: the Agent changed after planning. Run apply again.`,
					)
				}
				targets.add(selectedAgent)
			}
			for (const target of targets) {
				const dependency = applied.get(target)
				if (dependency === undefined) {
					return yield* usageError(`${file}: no applied ID for ${target}.`)
				}
				if ((yield* verifyUnchanged(target, dependency.resource)) === null) {
					return yield* usageError(
						`${target}: the dependency was archived or deleted after planning. Run apply again.`,
					)
				}
			}
			const desired =
				deferredReferences.length === 0
					? planned
					: withReferenceIds(
							{ ...source, definition: planned, references: deferredReferences },
							(ref) => applied.get(ref.target),
						)
			const hash = fingerprint(desired)
			let confirmed: Resource
			if (row.action === "create") {
				const requestBody = pending === undefined ? desired : pendingDefinition(source, pending)
				if (requestBody === undefined) {
					return yield* usageError(
						`${file}: a create is awaiting confirmation with a different definition. Restore the original definition and apply it once.`,
					)
				}
				const key = pending?.key ?? (yield* client.generateIdempotencyKey)
				const requestHash = pending?.hash ?? hash
				if (pending === undefined) {
					pendingCreates[file] = yield* pendingCreate(
						source,
						requestBody,
						key,
						requestHash,
						(path) => applied.get(path),
					)
					yield* save
				}
				const clearPending = () => {
					delete pendingCreates[file]
					return save
				}
				const request = createResource(api, requestBody, key)
				const created = yield* request.pipe(
					Effect.catch((error) => {
						if (isCapacityRejection(error)) {
							const cleanup = Array.from(remaining).find(
								({ row, remote }) => row.action === "archive" && remote?.type === "automation",
							)
							if (cleanup !== undefined) {
								const awaiting = Object.entries(pendingCreates).find(
									([path, entry]) => path !== file && entry.kind === "automation",
								)?.[0]
								if (awaiting !== undefined) {
									return clearPending().pipe(
										Effect.andThen(
											usageError(
												`Confirm the pending create for ${awaiting} before archiving an automation to free capacity.`,
											),
										),
									)
								}
								// The capacity slot is released by a policy after the archive commits.
								return remove(cleanup).pipe(
									Effect.tapError(clearPending),
									Effect.andThen(
										request.pipe(
											Effect.retry({
												while: isCapacityRejection,
												schedule: Schedule.spaced("250 millis"),
												times: 20,
											}),
										),
									),
								)
							}
						}
						return Effect.fail(error)
					}),
					Effect.tapError((error) => {
						if (isRejectedCreate(error, pending === undefined)) {
							return clearPending()
						}
						return Effect.void
					}),
					Effect.mapError(formatClientError),
					Effect.mapError(refusedIn(file)),
				)
				const ownsReceipt = ([other, entry]: [string, LockEntry]) =>
					other !== file && entry.kind === requestBody.kind && entry.id === created.id
				const owner =
					Object.entries(resources).find(ownsReceipt)?.[0] ??
					Object.entries(original.resources).find(ownsReceipt)?.[0]
				if (owner !== undefined) {
					return yield* usageError(
						`${file}: the create returned ${requestBody.kind} ${created.id}, already owned by ${owner}.`,
					)
				}
				// A create receipt identifies the resource even if its projection has since changed.
				resources[file] = { kind: requestBody.kind, id: created.id, hash: requestHash }
				delete pendingCreates[file]
				yield* save
				const matches = matchesDefinition(requestBody)
				confirmed =
					pending === undefined
						? yield* confirmResource(created, matches)
						: yield* confirmCreateReplay(api, requestBody.kind, created.id, matches)
				confirmed = yield* reconcile(file, desired, confirmed)
			} else {
				if (current === null) {
					return yield* usageError(`${file}: the plan has no resource to update.`)
				}
				confirmed = row.action === "unchanged" ? current : yield* reconcile(file, desired, current)
			}
			const confirmedHash = lockHashOf(confirmed, desired)
			if (resources[file]?.hash !== confirmedHash || resources[file]?.id !== confirmed.id) {
				resources[file] = { kind: confirmed.type, id: confirmed.id, hash: confirmedHash }
				yield* save
			}
			applied.set(
				file,
				confirmed.type === "agent"
					? { id: confirmed.id, version: confirmed.version, resource: confirmed }
					: { id: confirmed.id, resource: confirmed },
			)
			results.push({ ...row, id: confirmed.id })
		}

		// Channels move off an agent or environment before it is archived.
		const channels = yield* executeChannels(
			client,
			plan.channels,
			(path) => applied.get(path)?.id,
			{
				resources,
				pendingCreates,
				save,
			},
		)
		for (const item of remaining) {
			yield* remove(item)
		}
		results.push(...channels.rows, ...plan.removed.map(({ row }) => row))
		return { rows: results, setups: channels.setups }
	})
