import { AuditRecord, AuditRecordId } from "@checkfu/sdk/Schemas"
import type { AuditFilterQuery } from "@checkfu/sdk/Api"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import {
	AUDIT_CHRONOLOGICAL_PAGE_SIZE,
	AuditStore,
	makeWorkspaceAuditVerifier,
} from "../Audit/AuditStore.ts"
import type { StoredAuditRow } from "../Audit/AuditStore.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import type { AuditFilter } from "../Tenant/TenantStore.ts"
import { CheckfuApi } from "./Api.ts"
import { handled, reject } from "./HttpHelpers.ts"
import { CurrentWorkspace } from "./WorkspaceContext.ts"

const decodeDetailJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.JsonObject))
const encodeAuditRecordJson = Schema.encodeSync(
	Schema.fromJsonString(Schema.toCodecJson(AuditRecord)),
)
const utf8Encoder = new TextEncoder()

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

const auditFilter = ({
	from,
	to,
	action,
	actor_id,
	resource_id,
}: typeof AuditFilterQuery.Type): AuditFilter => ({
	...(action === undefined ? {} : { action }),
	...(actor_id === undefined ? {} : { actor_id }),
	...(resource_id === undefined ? {} : { resource_id }),
	...(from === undefined ? {} : { from_ms: DateTime.toEpochMillis(from) }),
	...(to === undefined ? {} : { to_ms: DateTime.toEpochMillis(to) }),
})

const encodeAuditExportPageChunk = (
	records: ReadonlyArray<StoredAuditRow>,
	emittedAny: boolean,
) => {
	if (records.length === 0) {
		return { chunk: new Uint8Array(0), emittedAny }
	}
	const parts: Array<string> = []
	let hasEmitted = emittedAny
	for (const row of records) {
		parts.push(`${hasEmitted ? "," : ""}${encodeAuditRecordJson(toAuditRecord(row))}`)
		hasEmitted = true
	}
	return { chunk: utf8Encoder.encode(parts.join("")), emittedAny: hasEmitted }
}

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
						const page = query.page === undefined ? undefined : Number(query.page)
						if (
							page !== undefined &&
							(!Number.isSafeInteger(page) || page < 1 || String(page) !== query.page)
						) {
							return yield* reject(
								400,
								"Invalid audit page. Use next_page from the previous response.",
							)
						}
						const result = yield* store.list(workspaceId, {
							...auditFilter(query),
							...(query.limit === undefined ? {} : { limit: query.limit }),
							...(page === undefined ? {} : { page }),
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
			.handleRaw("export", ({ query }) =>
				handled(
					Effect.gen(function* () {
						const workspaceId = yield* CurrentWorkspace
						const head = yield* tenants.forTenant(workspaceId).getAuditChainHead(workspaceId)
						const firstPage = yield* store.listChronologicalPage(workspaceId, {
							...auditFilter(query),
							limit: AUDIT_CHRONOLOGICAL_PAGE_SIZE,
						})
						type ExportStreamState =
							| {
									readonly phase: "page"
									readonly records: ReadonlyArray<StoredAuditRow>
									readonly nextAfterSequence: number | null
									readonly emittedAny: boolean
							  }
							| {
									readonly phase: "fetch"
									readonly afterSequence: number
									readonly emittedAny: boolean
							  }
							| { readonly phase: "close" }
							| { readonly phase: "done" }

						const headerChunk = utf8Encoder.encode(
							`{"workspace_id":${JSON.stringify(workspaceId)},"format":"json","head_sequence":${head.sequence},"head_hash":${JSON.stringify(head.head_hash)},"records":[`,
						)
						const footerChunk = utf8Encoder.encode("]}")

						const bodyPages = Stream.unfold<ExportStreamState, Uint8Array, never, never>(
							{
								phase: "page",
								records: firstPage.records,
								nextAfterSequence: firstPage.next_after_sequence,
								emittedAny: false,
							},
							(state) => {
								if (state.phase === "done") {
									return Effect.undefined
								}
								if (state.phase === "close") {
									return Effect.succeed([footerChunk, { phase: "done" } as const] as const)
								}
								if (state.phase === "page") {
									const { chunk, emittedAny } = encodeAuditExportPageChunk(
										state.records,
										state.emittedAny,
									)
									const nextState: ExportStreamState =
										state.nextAfterSequence === null
											? { phase: "close" }
											: {
													phase: "fetch",
													afterSequence: state.nextAfterSequence,
													emittedAny,
												}
									return Effect.succeed([chunk, nextState] as const)
								}
								return store
									.listChronologicalPage(workspaceId, {
										...auditFilter(query),
										after_sequence: state.afterSequence,
										limit: AUDIT_CHRONOLOGICAL_PAGE_SIZE,
									})
									.pipe(
										Effect.map((page) => {
											const { chunk, emittedAny } = encodeAuditExportPageChunk(
												page.records,
												state.emittedAny,
											)
											const nextState: ExportStreamState =
												page.next_after_sequence === null
													? { phase: "close" }
													: {
															phase: "fetch",
															afterSequence: page.next_after_sequence,
															emittedAny,
														}
											return [chunk, nextState] as const
										}),
									)
							},
						)

						return HttpServerResponse.stream(Stream.concat(Stream.make(headerChunk), bodyPages), {
							status: 200,
							contentType: "application/json",
						})
					}),
				),
			)
	}),
)
