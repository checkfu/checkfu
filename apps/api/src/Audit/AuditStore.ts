import type { WebhookPublicationEventType } from "@checkfu/domain/Webhook"
import { AuditRecordId } from "@checkfu/sdk/Schemas"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import type { CanonicalJsonValue } from "@checkfu/sdk/Security"
import { canonicalJson } from "@checkfu/sdk/Security"
import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Data from "effect/Data"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Schedule from "effect/Schedule"
import { randomId } from "../Http/HttpHelpers.ts"
import { idempotentId } from "../ResourceIds.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import type { AuditFilter } from "../Tenant/TenantStore.ts"
import { auditContentText, auditHeadText } from "./AuditHash.ts"
import type { AuditContent } from "./AuditHash.ts"

const utf8 = new TextEncoder()

/** Bounded page size used when walking chronological audit chains for verification and export. */
export const AUDIT_CHRONOLOGICAL_PAGE_SIZE = 250

export interface StoredAuditRow {
	readonly id: AuditRecordId
	readonly workspace_id: WorkspaceId
	readonly sequence: number
	readonly action: string
	readonly actor_id: string
	readonly resource_id: string
	readonly detail_json: string
	readonly previous_head_hash: string
	readonly content_hash: string
	readonly head_hash: string
	readonly redaction_target_record_id: string
	readonly redaction_original_hash: string
	readonly redaction_replacement_hash: string
	readonly occurred_at_ms: number
}

export interface AuditChronologicalPage {
	readonly records: ReadonlyArray<StoredAuditRow>
	readonly next_after_sequence: number | null
}

const matches = (row: StoredAuditRow, filter: AuditFilter = {}): boolean =>
	(filter.action === undefined || row.action === filter.action) &&
	(filter.actor_id === undefined || row.actor_id === filter.actor_id) &&
	(filter.resource_id === undefined || row.resource_id === filter.resource_id) &&
	(filter.from_ms === undefined || row.occurred_at_ms >= filter.from_ms) &&
	(filter.to_ms === undefined || row.occurred_at_ms < filter.to_ms)

export interface AuditStoreService {
	readonly insert: (row: StoredAuditRow) => Effect.Effect<void>
	readonly list: (
		workspaceId: WorkspaceId,
		options?: AuditFilter & { readonly limit?: number; readonly page?: number },
	) => Effect.Effect<{
		readonly records: ReadonlyArray<StoredAuditRow>
		readonly next_page: string | null
	}>
	readonly listChronologicalPage: (
		workspaceId: WorkspaceId,
		options?: AuditFilter & { readonly after_sequence?: number; readonly limit?: number },
	) => Effect.Effect<AuditChronologicalPage>
}

/** A chronological read stays at the head announced before its first page, even across appends. */
export const auditSnapshotReader =
	(store: AuditStoreService, workspaceId: WorkspaceId, through: number, filter: AuditFilter = {}) =>
	(after?: number): Effect.Effect<AuditChronologicalPage> => {
		const remaining = through - (after ?? 0)
		if (remaining <= 0) {
			return Effect.succeed({ records: [], next_after_sequence: null })
		}
		return Effect.map(
			store.listChronologicalPage(workspaceId, {
				...filter,
				...(after === undefined ? {} : { after_sequence: after }),
				limit: Math.min(remaining, AUDIT_CHRONOLOGICAL_PAGE_SIZE),
			}),
			({ records, next_after_sequence }) => ({
				// Filtered pages can cross the head even when fewer than the requested rows match.
				records: records.filter((row) => row.sequence <= through),
				next_after_sequence:
					next_after_sequence !== null && next_after_sequence < through
						? next_after_sequence
						: null,
			}),
		)
	}

export class AuditStore extends Context.Service<AuditStore, AuditStoreService>()(
	"@checkfu/api/AuditStore",
) {}

export const computeAuditContentHash = (digest: Digest.Digest["Service"], input: AuditContent) =>
	digest.digestHex(Digest.sha256, utf8.encode(auditContentText(input)))

export const computeAuditHeadHash = (
	digest: Digest.Digest["Service"],
	previousHeadHash: string,
	contentHash: string,
) => digest.digestHex(Digest.sha256, utf8.encode(auditHeadText(previousHeadHash, contentHash)))

export const makeAuditStoreMemory = () => {
	const rows = new Map<string, StoredAuditRow>()

	const service: AuditStoreService = {
		insert: (row) =>
			Effect.sync(() => {
				rows.set(`${row.workspace_id}:${row.sequence}`, row)
			}),
		list: (workspaceId, options) =>
			Effect.sync(() => {
				const cursorSeq = options?.page
				const matching = [...rows.values()]
					.filter(
						(row) =>
							row.workspace_id === workspaceId &&
							matches(row, options) &&
							(cursorSeq === undefined || row.sequence < cursorSeq),
					)
					.toSorted((a, b) => b.sequence - a.sequence)
				const limit = Math.max(1, Math.min(options?.limit ?? 50, 100))
				const records = matching.slice(0, limit)
				const last = records.at(-1)
				return {
					records,
					next_page: matching.length > limit && last !== undefined ? String(last.sequence) : null,
				}
			}),
		listChronologicalPage: (workspaceId, options) =>
			Effect.sync(() => {
				const limit = Math.max(
					1,
					Math.min(Math.floor(options?.limit ?? AUDIT_CHRONOLOGICAL_PAGE_SIZE), 500),
				)
				const afterSequence = options?.after_sequence
				const matching = [...rows.values()]
					.filter(
						(row) =>
							row.workspace_id === workspaceId &&
							matches(row, options) &&
							(afterSequence === undefined ||
								!Number.isSafeInteger(afterSequence) ||
								row.sequence > afterSequence),
					)
					.toSorted((a, b) => a.sequence - b.sequence)
				const records = matching.slice(0, limit)
				const last = records.at(-1)
				return {
					records,
					next_after_sequence: matching.length > limit && last !== undefined ? last.sequence : null,
				}
			}),
	}

	return {
		service,
		rows,
		layer: Layer.succeed(AuditStore, service),
	}
}

/** Who is making the current request: an API key ID, `root`, or a session ID for a session token. */
export const AuditActor = Context.Reference<string>("@checkfu/api/AuditActor", {
	defaultValue: () => "",
})

/** Every change the audit log records: a vault's own events, and these. */
type AuditAction =
	| WebhookPublicationEventType
	| `invite.${"created" | "accepted" | "revoked"}`
	| `membership.${"create" | "update" | "delete" | "sync"}`
	| "activity.exported"
	| "activity.listed"
	| "api_key.archived"
	| "api_key.created"
	| "budget.archived"
	| "budget.created"
	| "budget.paused"
	| "budget.resumed"
	| "budget.updated"
	| "channel_identity.created"
	| "channel_pairing_code.created"
	| "custody.rewrapped"
	| "environment.created"
	| "environment.networking_changed"
	| "environment.runner_key_created"
	| "environment.runner_key_deleted"
	| "history_store.deleted"
	| "history_store.set"
	| "inbound_binding.created"
	| "inbound_binding.revoked"
	| "inbound_binding.signing_secret_set"
	| "oauth_client.created"
	| "oauth_client.deleted"
	| "otel_exporter.created"
	| "otel_exporter.deleted"
	| "provider_credential.created"
	| "provider_credential.deleted"
	| "provider_credential.updated"
	| "session.agent_updated"
	| "session.process_started"
	| "vault.tool_called"
	| "vault.tool_finished"
	| "vault.updated"
	| "vault_credential.updated"
	| "webhook.created"
	| "webhook.deleted"
	| "webhook.secret_rotated"
	| "webhook.updated"
	| "workspace.created"
	| "workspace.deleted"
	| "workspace.default_models_changed"
	| "workspace.limits_changed"
	| "workspace.paused"
	| "workspace.resumed"
	| "workspace.stop_requested"

/** The log could not be reached, or did not take the entry. */
class AuditUnavailable extends Data.TaggedError("AuditUnavailable") {}

class AuditHeadMoved extends Data.TaggedError("AuditHeadMoved") {}

interface AuditEntry {
	readonly workspace_id: WorkspaceId
	readonly action: AuditAction
	readonly actor_id?: string
	readonly resource_id: string
	/**
	 * Tells this change of the resource from the others with the same action. The log keeps one record
	 * per change, so a request sent again after it was cut writes the record it still misses.
	 */
	readonly change?: string
	readonly detail?: Readonly<Record<string, CanonicalJsonValue>>
}

const writeEntry = (input: AuditEntry) =>
	Effect.gen(function* () {
		const tenants = Option.getOrUndefined(yield* Effect.serviceOption(TenantClient))
		const store = Option.getOrUndefined(yield* Effect.serviceOption(AuditStore))
		const digest = Option.getOrUndefined(yield* Effect.serviceOption(Digest.Digest))
		const random = Option.getOrUndefined(yield* Effect.serviceOption(SecureRandom.SecureRandom))
		if (
			tenants === undefined ||
			store === undefined ||
			digest === undefined ||
			random === undefined
		) {
			return
		}
		const tenant = tenants.forTenant(input.workspace_id)
		const detailJson = canonicalJson(input.detail ?? {})
		const actorId = input.actor_id ?? (yield* AuditActor)
		const recordId = AuditRecordId.make(
			input.change === undefined
				? yield* randomId(random, "aud")
				: yield* idempotentId(digest, "aud", [
						input.workspace_id,
						input.action,
						input.resource_id,
						input.change,
					]),
		)

		// The workspace's object appends after a head that has moved. One of an earlier release refuses, and is asked again.
		for (let attempt = 0; attempt < 5; attempt += 1) {
			const head = yield* tenant.getAuditChainHead(input.workspace_id)
			const nextSequence = head.sequence + 1
			const occurredAtMs = yield* Clock.currentTimeMillis
			const contentHash = yield* computeAuditContentHash(digest, {
				workspace_id: input.workspace_id,
				sequence: nextSequence,
				action: input.action,
				actor_id: actorId,
				resource_id: input.resource_id,
				detail_json: detailJson,
				occurred_at_ms: occurredAtMs,
			})
			const headHash = yield* computeAuditHeadHash(digest, head.head_hash, contentHash)
			const appended = yield* tenant.appendAuditChainRecord({
				id: recordId,
				workspace_id: input.workspace_id,
				expected_sequence: head.sequence,
				action: input.action,
				actor_id: actorId,
				resource_id: input.resource_id,
				detail_json: detailJson,
				previous_head_hash: head.head_hash,
				content_hash: contentHash,
				head_hash: headHash,
				redaction_target_record_id: "",
				redaction_original_hash: "",
				redaction_replacement_hash: "",
				occurred_at_ms: occurredAtMs,
			})
			if (appended.ok) {
				if (appended.repeated === true || appended.sequence !== nextSequence) {
					return
				}
				yield* store.insert({
					id: recordId,
					workspace_id: input.workspace_id,
					sequence: nextSequence,
					action: input.action,
					actor_id: actorId,
					resource_id: input.resource_id,
					detail_json: detailJson,
					previous_head_hash: head.head_hash,
					content_hash: contentHash,
					head_hash: headHash,
					redaction_target_record_id: "",
					redaction_original_hash: "",
					redaction_replacement_hash: "",
					occurred_at_ms: occurredAtMs,
				})
				return
			}
		}
		return yield* new AuditHeadMoved()
	})

const notRecorded = (
	{ workspace_id, action, resource_id }: AuditEntry,
	cause: Cause.Cause<unknown>,
) => Effect.logError("Audit entry not recorded", { workspace_id, action, resource_id }, cause)

/** Records an entry. A log that cannot be reached is a defect; an entry it did not take is only logged. */
export const appendWorkspaceAudit = (input: AuditEntry) =>
	writeEntry(input).pipe(Effect.catch((error) => notRecorded(input, Cause.fail(error))))

/** Records what is about to happen. When this fails, it must not happen. */
export const auditBeforehand = (input: AuditEntry & { readonly change: string }) =>
	writeEntry(input).pipe(
		Effect.sandbox,
		Effect.catch((error) =>
			Cause.hasInterrupts(error)
				? Effect.interrupt
				: Effect.andThen(notRecorded(input, error), new AuditUnavailable()),
		),
	)

/**
 * Records a change that is already saved, so it never fails: the caller may hold a secret that is shown
 * once. The entry is named by its change, so repeating the write adds no second record.
 */
export const auditSavedChange = (input: AuditEntry & { readonly change: string }) =>
	writeEntry(input).pipe(
		Effect.sandbox,
		Effect.retry({
			times: 2,
			schedule: Schedule.exponential("100 millis"),
			while: (cause) => !Cause.hasInterrupts(cause),
		}),
		Effect.catch((error) =>
			Cause.hasInterrupts(error) ? Effect.interrupt : notRecorded(input, error),
		),
	)

export const makeWorkspaceAuditVerifier = Effect.gen(function* () {
	const tenants = yield* TenantClient
	const store = yield* AuditStore
	const digest = yield* Digest.Digest
	return (workspaceId: WorkspaceId) =>
		Effect.gen(function* () {
			const head = yield* tenants.forTenant(workspaceId).getAuditChainHead(workspaceId)
			const prunedThrough = head.pruned_through_sequence
			const prunedHeadHash = head.pruned_head_hash

			if (
				!Number.isSafeInteger(prunedThrough) ||
				prunedThrough < 0 ||
				prunedThrough > head.sequence ||
				(prunedThrough > 0 && prunedHeadHash === "") ||
				(prunedThrough === 0 && prunedHeadHash !== "")
			) {
				return {
					workspace_id: workspaceId,
					valid: false,
					checked_records: 0,
					head_sequence: head.sequence,
					head_hash: head.head_hash,
					first_invalid_sequence: Math.max(1, prunedThrough),
					reason: `Invalid audit retention checkpoint (${prunedThrough}, ${prunedHeadHash || "empty"}) for chain head (${head.sequence}).`,
				}
			}

			let expectedPreviousHead = prunedHeadHash
			let expectedSequence = prunedThrough + 1
			let checkedRecords = 0
			const readPage = auditSnapshotReader(store, workspaceId, head.sequence)
			let afterSequence: number | undefined = undefined

			while (true) {
				const page: AuditChronologicalPage = yield* readPage(afterSequence)

				for (const row of page.records) {
					if (row.sequence !== expectedSequence) {
						return {
							workspace_id: workspaceId,
							valid: false,
							checked_records: checkedRecords,
							head_sequence: head.sequence,
							head_hash: head.head_hash,
							first_invalid_sequence: expectedSequence,
							reason: `Missing or out-of-order audit sequence: expected ${expectedSequence}, found ${row.sequence}.`,
						}
					}
					if (row.previous_head_hash !== expectedPreviousHead) {
						return {
							workspace_id: workspaceId,
							valid: false,
							checked_records: checkedRecords + 1,
							head_sequence: head.sequence,
							head_hash: head.head_hash,
							first_invalid_sequence: row.sequence,
							reason: `Previous head hash mismatch at sequence ${row.sequence}.`,
						}
					}
					const recomputedContent = yield* computeAuditContentHash(digest, {
						workspace_id: row.workspace_id,
						sequence: row.sequence,
						action: row.action,
						actor_id: row.actor_id,
						resource_id: row.resource_id,
						detail_json: row.detail_json,
						occurred_at_ms: row.occurred_at_ms,
					})
					if (recomputedContent !== row.content_hash) {
						return {
							workspace_id: workspaceId,
							valid: false,
							checked_records: checkedRecords + 1,
							head_sequence: head.sequence,
							head_hash: head.head_hash,
							first_invalid_sequence: row.sequence,
							reason: `Content hash mismatch at sequence ${row.sequence}.`,
						}
					}
					const recomputedHead = yield* computeAuditHeadHash(
						digest,
						row.previous_head_hash,
						recomputedContent,
					)
					if (recomputedHead !== row.head_hash) {
						return {
							workspace_id: workspaceId,
							valid: false,
							checked_records: checkedRecords + 1,
							head_sequence: head.sequence,
							head_hash: head.head_hash,
							first_invalid_sequence: row.sequence,
							reason: `Head hash mismatch at sequence ${row.sequence}.`,
						}
					}
					expectedPreviousHead = recomputedHead
					expectedSequence += 1
					checkedRecords += 1
				}

				if (page.next_after_sequence === null) {
					break
				}
				afterSequence = page.next_after_sequence
			}

			const lastVerifiedSequence = expectedSequence - 1
			if (lastVerifiedSequence !== head.sequence || expectedPreviousHead !== head.head_hash) {
				return {
					workspace_id: workspaceId,
					valid: false,
					checked_records: checkedRecords,
					head_sequence: head.sequence,
					head_hash: head.head_hash,
					first_invalid_sequence: lastVerifiedSequence + 1,
					reason: `Stored chain head (${lastVerifiedSequence}, ${expectedPreviousHead || "empty"}) does not match authoritative chain head (${head.sequence}, ${head.head_hash || "empty"}).`,
				}
			}

			return {
				workspace_id: workspaceId,
				valid: true,
				checked_records: checkedRecords,
				head_sequence: head.sequence,
				head_hash: head.head_hash,
				first_invalid_sequence: null,
				reason: null,
			}
		})
})
