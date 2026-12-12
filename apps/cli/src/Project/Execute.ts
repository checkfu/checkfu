import type { LockEntry, PendingCreate, ProjectLockfile } from "@checkfu/authoring/lockfile"
import { ERROR_CODES } from "@checkfu/sdk"
import * as Effect from "effect/Effect"
import type { CheckfuClient } from "../Client.ts"
import { apiErrorStatus, formatClientError, isApiErrorEnvelope, usageError } from "../Errors.ts"
import { writeLockfile } from "./Lockfile.ts"
import { hashOf, pendingDefinition } from "./Plan.ts"
import type { PlanRow, ProjectPlan } from "./Plan.ts"
import {
	archiveResource,
	confirmCreateReplay,
	confirmResource,
	createResource,
	fingerprint,
	matchesConfiguration,
	readRemote,
	resourceRevision,
	updateResource,
} from "./Resources.ts"
import type { Resource } from "./Resources.ts"
import type { Definition } from "./Source.ts"

const isRejectedCreate = (error: unknown, fresh: boolean): boolean =>
	isApiErrorEnvelope(error) &&
	((error.error.type === "invalid_request_error" &&
		error.error.code === ERROR_CODES.agentModelUnavailable) ||
		(fresh && [400, 401, 404, 413, 415].includes(apiErrorStatus(error))))

const matchesDefinition = (desired: Definition) => (resource: Resource) =>
	resource.archived_at === null && matchesConfiguration(resource, desired)

const pendingCreate = (definition: Definition, key: string, hash: string): PendingCreate => ({
	kind: definition.kind,
	key,
	hash,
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
			const updated = yield* updateResource(api, desired, latest)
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

		const results: Array<PlanRow> = []
		for (const { row, source, current, desired, pending } of plan.resources) {
			const file = row.file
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
					pendingCreates[file] = pendingCreate(requestBody, key, requestHash)
					yield* save
				}
				const clearPending = () => {
					delete pendingCreates[file]
					return save
				}
				const created = yield* createResource(api, requestBody, key).pipe(
					Effect.tapError((error) => {
						if (isRejectedCreate(error, pending === undefined)) {
							return clearPending()
						}
						return Effect.void
					}),
					Effect.mapError(formatClientError),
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
			const confirmedHash = hashOf(confirmed)
			if (resources[file]?.hash !== confirmedHash || resources[file]?.id !== confirmed.id) {
				resources[file] = { kind: confirmed.type, id: confirmed.id, hash: confirmedHash }
				yield* save
			}
			results.push({ ...row, id: confirmed.id })
		}

		for (const item of remaining) {
			yield* remove(item)
		}
		results.push(...plan.removed.map(({ row }) => row))
		return results
	})
