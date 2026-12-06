import * as Cloudflare from "@alchemy.run/cloudflare"
import * as SQL from "@alchemy.run/cloudflare/D1/SQL"
import {
	AppendAuditRecord,
	AuditChain,
	AuditRecordId,
} from "@checkfu/domain/Audit/AuditChain.aggregate"
import { WorkspaceId } from "@checkfu/sdk/Schemas"
import type { CanonicalJsonValue } from "@checkfu/sdk/Security"
import { canonicalJson } from "@checkfu/sdk/Security"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as SqlClient from "effect/sql/SqlClient"
import { ListingDatabase } from "../D1ListingStore.ts"
import { randomId } from "../Http/HttpHelpers.ts"

const utf8 = new TextEncoder()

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

export interface AuditStoreService {
	readonly insert: (row: StoredAuditRow) => Effect.Effect<void>
	readonly list: (
		workspaceId: WorkspaceId,
		options?: { readonly action?: string; readonly limit?: number; readonly page?: string },
	) => Effect.Effect<{
		readonly records: ReadonlyArray<StoredAuditRow>
		readonly next_page: string | null
	}>
	readonly listChronological: (
		workspaceId: WorkspaceId,
		action?: string,
	) => Effect.Effect<ReadonlyArray<StoredAuditRow>>
	readonly deleteByWorkspace: (workspaceId: WorkspaceId) => Effect.Effect<number>
}

export class AuditStore extends Context.Service<AuditStore, AuditStoreService>()(
	"@checkfu/api/AuditStore",
) {}

export const computeAuditContentHash = (
	digest: Digest.Digest["Service"],
	input: {
		readonly workspace_id: string
		readonly sequence: number
		readonly action: string
		readonly actor_id: string
		readonly resource_id: string
		readonly detail_json: string
		readonly occurred_at_ms: number
	},
) =>
	digest.digestHex(
		Digest.sha256,
		utf8.encode(
			canonicalJson({
				v: 2,
				workspace_id: input.workspace_id,
				sequence: input.sequence,
				action: input.action,
				actor_id: input.actor_id,
				resource_id: input.resource_id,
				detail_json: input.detail_json,
				occurred_at_ms: input.occurred_at_ms,
			}),
		),
	)

export const computeAuditHeadHash = (
	digest: Digest.Digest["Service"],
	previousHeadHash: string,
	contentHash: string,
) =>
	digest.digestHex(
		Digest.sha256,
		utf8.encode(
			canonicalJson({
				v: 2,
				previous_head_hash: previousHeadHash,
				content_hash: contentHash,
			}),
		),
	)

export const makeAuditStoreMemory = () => {
	const rows = new Map<string, StoredAuditRow>()

	const service: AuditStoreService = {
		insert: (row) =>
			Effect.sync(() => {
				rows.set(`${row.workspace_id}:${row.sequence}`, row)
			}),
		list: (workspaceId, options) =>
			Effect.sync(() => {
				const cursorSeq = options?.page === undefined ? null : Number(options.page)
				const matching = [...rows.values()]
					.filter(
						(row) =>
							row.workspace_id === workspaceId &&
							(options?.action === undefined || row.action === options.action) &&
							(cursorSeq === null || !Number.isSafeInteger(cursorSeq) || row.sequence < cursorSeq),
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
		listChronological: (workspaceId, action) =>
			Effect.sync(() =>
				[...rows.values()]
					.filter(
						(row) =>
							row.workspace_id === workspaceId && (action === undefined || row.action === action),
					)
					.toSorted((a, b) => a.sequence - b.sequence),
			),
		deleteByWorkspace: (workspaceId) =>
			Effect.sync(() => {
				let deleted = 0
				for (const [key, row] of rows) {
					if (row.workspace_id === workspaceId) {
						rows.delete(key)
						deleted += 1
					}
				}
				return deleted
			}),
	}

	return {
		service,
		rows,
		layer: Layer.succeed(AuditStore, service),
	}
}

interface SqlAuditRow {
	readonly id: string
	readonly workspace_id: string
	readonly sequence: number | string | bigint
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
	readonly occurred_at_ms: number | string | bigint
}

const toStoredAuditRow = (row: SqlAuditRow): StoredAuditRow => ({
	id: AuditRecordId.make(row.id),
	workspace_id: WorkspaceId.make(row.workspace_id),
	sequence: Number(row.sequence),
	action: row.action,
	actor_id: row.actor_id,
	resource_id: row.resource_id,
	detail_json: row.detail_json,
	previous_head_hash: row.previous_head_hash,
	content_hash: row.content_hash,
	head_hash: row.head_hash,
	redaction_target_record_id: row.redaction_target_record_id,
	redaction_original_hash: row.redaction_original_hash,
	redaction_replacement_hash: row.redaction_replacement_hash,
	occurred_at_ms: Number(row.occurred_at_ms),
})

export const SqlAuditStore = Layer.effect(
	AuditStore,
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient
		return AuditStore.of({
			insert: (row) =>
				Effect.orDie(
					sql`INSERT INTO audit_records (
						id, workspace_id, sequence, action, actor_id, resource_id, detail_json,
						previous_head_hash, content_hash, head_hash,
						redaction_target_record_id, redaction_original_hash, redaction_replacement_hash,
						occurred_at_ms
					) VALUES (
						${row.id}, ${row.workspace_id}, ${row.sequence}, ${row.action}, ${row.actor_id},
						${row.resource_id}, ${row.detail_json}, ${row.previous_head_hash},
						${row.content_hash}, ${row.head_hash},
						${row.redaction_target_record_id}, ${row.redaction_original_hash},
						${row.redaction_replacement_hash}, ${row.occurred_at_ms}
					) ON CONFLICT (workspace_id, sequence) DO NOTHING`,
				).pipe(Effect.asVoid),
			list: (workspaceId, options) =>
				Effect.orDie(
					Effect.gen(function* () {
						const cursorSeq = options?.page === undefined ? null : Number(options.page)
						const limit = Math.max(1, Math.min(options?.limit ?? 50, 100))
						const where = sql.and([
							sql`workspace_id = ${workspaceId}`,
							...(options?.action === undefined ? [] : [sql`action = ${options.action}`]),
							...(cursorSeq === null || !Number.isSafeInteger(cursorSeq)
								? []
								: [sql`sequence < ${cursorSeq}`]),
						])
						const fetched = yield* sql<SqlAuditRow>`
							SELECT id, workspace_id, sequence, action, actor_id, resource_id, detail_json,
								previous_head_hash, content_hash, head_hash,
								redaction_target_record_id, redaction_original_hash, redaction_replacement_hash,
								occurred_at_ms
							FROM audit_records
							WHERE ${where}
							ORDER BY sequence DESC
							LIMIT ${limit + 1}
						`
						const hasMore = fetched.length > limit
						const records = fetched.slice(0, limit).map(toStoredAuditRow)
						const last = records.at(-1)
						return {
							records,
							next_page: hasMore && last !== undefined ? String(last.sequence) : null,
						}
					}),
				),
			listChronological: (workspaceId, action) =>
				Effect.orDie(
					Effect.gen(function* () {
						const where = sql.and([
							sql`workspace_id = ${workspaceId}`,
							...(action === undefined ? [] : [sql`action = ${action}`]),
						])
						const fetched = yield* sql<SqlAuditRow>`
							SELECT id, workspace_id, sequence, action, actor_id, resource_id, detail_json,
								previous_head_hash, content_hash, head_hash,
								redaction_target_record_id, redaction_original_hash, redaction_replacement_hash,
								occurred_at_ms
							FROM audit_records
							WHERE ${where}
							ORDER BY sequence ASC
						`
						return fetched.map(toStoredAuditRow)
					}),
				),
			deleteByWorkspace: (workspaceId) =>
				Effect.orDie(
					Effect.gen(function* () {
						const countRows = yield* sql<{ readonly n: number | string }>`
							SELECT COUNT(*) AS n FROM audit_records WHERE workspace_id = ${workspaceId}
						`
						yield* sql`DELETE FROM audit_records WHERE workspace_id = ${workspaceId}`
						return Number(countRows[0]?.n ?? 0)
					}),
				),
		})
	}),
)

export const D1AuditStore = SqlAuditStore.pipe(
	Layer.provide(
		Layer.unwrap(
			Effect.gen(function* () {
				return SQL.D1Layer(yield* Cloudflare.D1.QueryDatabase(yield* ListingDatabase))
			}),
		),
	),
)

export const appendWorkspaceAudit = (input: {
	readonly workspace_id: WorkspaceId
	readonly action: string
	readonly actor_id?: string
	readonly resource_id: string
	readonly detail?: Readonly<Record<string, CanonicalJsonValue>>
}) =>
	Effect.gen(function* () {
		const chains = Option.getOrUndefined(yield* Effect.serviceOption(AuditChain))
		const store = Option.getOrUndefined(yield* Effect.serviceOption(AuditStore))
		const digest = Option.getOrUndefined(yield* Effect.serviceOption(Digest.Digest))
		const random = Option.getOrUndefined(yield* Effect.serviceOption(SecureRandom.SecureRandom))
		if (
			chains === undefined ||
			store === undefined ||
			digest === undefined ||
			random === undefined
		) {
			return
		}
		const detailJson = canonicalJson(input.detail ?? {})
		const actorId = input.actor_id ?? ""
		const recordId = AuditRecordId.make(yield* randomId(random, "aud"))

		for (let attempt = 0; attempt < 5; attempt += 1) {
			const head = yield* chains.get(input.workspace_id)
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
			const result = yield* Effect.result(
				chains.send(
					new AppendAuditRecord({
						workspace_id: input.workspace_id,
						record_id: recordId,
						expected_sequence: head.sequence,
						action: input.action,
						actor_id: actorId,
						resource_id: input.resource_id,
						detail_json: detailJson,
						content_hash: contentHash,
						head_hash: headHash,
						redaction_target_record_id: "",
						redaction_original_hash: "",
						redaction_replacement_hash: "",
					}),
				),
			)
			if (result._tag === "Success") {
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
			if (result.failure._tag !== "AuditChainConflict") {
				return
			}
		}
	}).pipe(Effect.ignore)

export const makeWorkspaceAuditVerifier = Effect.gen(function* () {
	const chains = yield* AuditChain
	const store = yield* AuditStore
	const digest = yield* Digest.Digest
	return (workspaceId: WorkspaceId) =>
		Effect.gen(function* () {
			const head = yield* chains.get(workspaceId)
			const records = yield* store.listChronological(workspaceId)

			let expectedPreviousHead = ""
			let expectedSequence = 1

			for (const row of records) {
				if (row.sequence !== expectedSequence) {
					return {
						workspace_id: workspaceId,
						valid: false,
						checked_records: expectedSequence - 1,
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
						checked_records: expectedSequence,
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
						checked_records: expectedSequence,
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
						checked_records: expectedSequence,
						head_sequence: head.sequence,
						head_hash: head.head_hash,
						first_invalid_sequence: row.sequence,
						reason: `Head hash mismatch at sequence ${row.sequence}.`,
					}
				}
				expectedPreviousHead = recomputedHead
				expectedSequence += 1
			}

			if (records.length !== head.sequence || expectedPreviousHead !== head.head_hash) {
				return {
					workspace_id: workspaceId,
					valid: false,
					checked_records: records.length,
					head_sequence: head.sequence,
					head_hash: head.head_hash,
					first_invalid_sequence: records.length + 1,
					reason: `Stored chain head (${records.length}, ${expectedPreviousHead || "empty"}) does not match authoritative chain head (${head.sequence}, ${head.head_hash || "empty"}).`,
				}
			}

			return {
				workspace_id: workspaceId,
				valid: true,
				checked_records: records.length,
				head_sequence: head.sequence,
				head_hash: head.head_hash,
				first_invalid_sequence: null,
				reason: null,
			}
		})
})

export const verifyWorkspaceAuditChain = (workspaceId: WorkspaceId) =>
	Effect.flatMap(makeWorkspaceAuditVerifier, (verify) => verify(workspaceId))
