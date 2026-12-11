import { AuditRecordId } from "@checkfu/sdk/Schemas"
import type { AuditRecord } from "@checkfu/sdk/Schemas"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { AuditStore, makeWorkspaceAuditVerifier } from "../Audit/AuditStore.ts"
import type { StoredAuditRow } from "../Audit/AuditStore.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import { CheckfuApi } from "./Api.ts"
import { handled } from "./HttpHelpers.ts"
import { CurrentWorkspace } from "./WorkspaceContext.ts"

const decodeDetailJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.JsonObject))

const parseDetailJson = (raw: string): AuditRecord["detail"] =>
	Option.getOrElse(decodeDetailJson(raw), () => ({}))

const toAuditRecord = (row: StoredAuditRow): AuditRecord => ({
	id: AuditRecordId.make(row.id),
	type: "audit_record",
	workspace_id: row.workspace_id,
	sequence: row.sequence,
	action: row.action,
	actor_id: row.actor_id === "" ? null : row.actor_id,
	resource_id: row.resource_id,
	detail: parseDetailJson(row.detail_json),
	previous_head_hash: row.previous_head_hash,
	content_hash: row.content_hash,
	head_hash: row.head_hash,
	occurred_at: DateTime.makeUnsafe(row.occurred_at_ms),
})

export const AuditLive = HttpApiBuilder.group(CheckfuApi, "audit", (handlers) =>
	Effect.gen(function* () {
		const store = yield* AuditStore
		const tenants = yield* TenantClient
		const verifyAuditChain = yield* makeWorkspaceAuditVerifier
		return handlers
			.handle("list", ({ query }) =>
				handled(
					Effect.gen(function* () {
						const workspaceId = yield* CurrentWorkspace
						const result = yield* store.list(workspaceId, {
							...(query.action === undefined ? {} : { action: query.action }),
							...(query.limit === undefined ? {} : { limit: query.limit }),
							...(query.page === undefined ? {} : { page: query.page }),
						})
						return {
							data: result.records.map(toAuditRecord),
							next_page: result.next_page,
						}
					}),
				),
			)
			.handle("verify", () =>
				handled(Effect.flatMap(CurrentWorkspace, (workspaceId) => verifyAuditChain(workspaceId))),
			)
			.handle("export", ({ query }) =>
				handled(
					Effect.gen(function* () {
						const workspaceId = yield* CurrentWorkspace
						const head = yield* tenants.forTenant(workspaceId).getAuditChainHead(workspaceId)
						const records = yield* store.listChronological(workspaceId, query.action)
						return {
							workspace_id: workspaceId,
							format: "json" as const,
							head_sequence: head.sequence,
							head_hash: head.head_hash,
							records: records.map(toAuditRecord),
						}
					}),
				),
			)
	}),
)
