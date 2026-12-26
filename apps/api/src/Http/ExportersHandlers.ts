import { parsePublicHttpsWebhookUrl } from "@checkfu/domain/Webhook"
import { MAX_TRACE_EXPORTERS } from "@checkfu/sdk/Limits"
import type { ExportResult, SessionTurnTrace, TraceSpan } from "@checkfu/sdk/Traces"
import * as Clock from "effect/Clock"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Hex from "effect/encoding/Hex"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import * as Option from "effect/Option"
import { auditSavedChange } from "../Audit/AuditStore.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import type { TenantStore } from "../Tenant/TenantStore.ts"
import { TraceTransport } from "../Webhooks/TraceTransport.ts"
import { CheckfuApi } from "./Api.ts"
import { handled, randomId, reject } from "./HttpHelpers.ts"
import { CurrentWorkspace } from "./WorkspaceContext.ts"

const publicView = ({
	id,
	config,
	created,
	last_delivery,
}: ReturnType<TenantStore["listExporters"]>[number]) => ({
	...config,
	id,
	created_at: DateTime.makeUnsafe(created),
	last_delivery,
})

export const ExportersLive = HttpApiBuilder.group(CheckfuApi, "otel_exporters", (handlers) =>
	Effect.gen(function* () {
		const tenants = yield* TenantClient
		const random = yield* SecureRandom.SecureRandom
		const host = Option.getOrUndefined(yield* Effect.serviceOption(TraceTransport))
		const find = (id: string) =>
			Effect.gen(function* () {
				const workspace = yield* CurrentWorkspace
				const tenant = tenants.forTenant(workspace)
				const [row] = yield* tenant.listExporters(workspace, id)
				if (!row) {
					return yield* reject(404, "Trace exporter not found.")
				}
				return { workspace, tenant, row }
			})
		return handlers
			.handle("create", ({ payload }) =>
				Effect.gen(function* () {
					const workspace = yield* CurrentWorkspace
					const { headers = {}, ...config } = payload
					const endpoint = parsePublicHttpsWebhookUrl(config.endpoint)
					if (endpoint === null) {
						return yield* reject(400, "Provide a public HTTPS trace collector URL.")
					}
					const clean: Record<string, string> = {}
					for (const [key, value] of Object.entries(headers)) {
						const name = key.toLowerCase()
						if (
							!/^(?:authorization|api-key|x-[a-z0-9-]{1,100})$/u.test(name) ||
							/^(?:x-checkfu-|x-forwarded-|x-real-ip|x-http-method)/u.test(name)
						) {
							return yield* reject(
								400,
								`The header "${key}" is not allowed. Use Authorization, Api-Key or a collector's own header that starts with X-. Headers that start with X-Checkfu-, X-Forwarded-, X-Real-IP or X-HTTP-Method are refused.`,
							)
						}
						if (Object.hasOwn(clean, name)) {
							return yield* reject(400, `The header "${key}" is given twice.`)
						}
						if (!/^[ -~]+$/u.test(value)) {
							return yield* reject(400, `The value of the header "${key}" must be printable ASCII.`)
						}
						clean[name] = value
					}
					const id = yield* randomId(random, "otel")
					const sealed = yield* (
						host?.sealTraceHeaders(workspace, id, endpoint, clean) ?? Effect.succeed(null)
					)
					if (sealed === null) {
						return yield* reject(503, "Trace header custody unavailable.")
					}
					const tenant = tenants.forTenant(workspace)
					if (config.protocol === "otlp_http_protobuf") {
						// A tenant object of v0.0.9 would keep this exporter and then fail to read any. It lacks
						// this method, so asking it for no files ends the request with a retry first.
						yield* tenant.getFiles([])
					}
					const now = yield* Clock.currentTimeMillis
					if (
						!(yield* tenant.createExporter(workspace, id, { ...config, endpoint }, sealed, now))
					) {
						return yield* reject(
							409,
							`A workspace can have ${MAX_TRACE_EXPORTERS} trace exporters.`,
						)
					}
					yield* auditSavedChange({
						workspace_id: workspace,
						action: "otel_exporter.created",
						resource_id: id,
						change: "created",
						detail: { name: config.name, host: new URL(endpoint).host },
					})
					return {
						...config,
						endpoint,
						id,
						created_at: DateTime.makeUnsafe(now),
						last_delivery: null,
					}
				}).pipe(handled),
			)
			.handle("retrieve", ({ params }) =>
				find(params.exporter_id).pipe(
					Effect.map(({ row }) => publicView(row)),
					handled,
				),
			)
			.handle("list", () =>
				Effect.gen(function* () {
					const workspace = yield* CurrentWorkspace
					return {
						data: (yield* tenants.forTenant(workspace).listExporters(workspace)).map(publicView),
					}
				}).pipe(handled),
			)
			.handle("delete", ({ params }) =>
				Effect.gen(function* () {
					const workspace = yield* CurrentWorkspace
					const id = params.exporter_id
					const tenant = tenants.forTenant(workspace)
					const [row] = yield* tenant.listExporters(workspace, id)
					const deleted = yield* tenant.deleteExporter(workspace, id)
					if (deleted && row !== undefined) {
						yield* auditSavedChange({
							workspace_id: workspace,
							action: "otel_exporter.deleted",
							resource_id: id,
							change: "deleted",
							detail: { name: row.config.name, host: new URL(row.config.endpoint).host },
						})
					}
					return { id, deleted }
				}).pipe(handled),
			)
			.handle("test", ({ params }) =>
				Effect.gen(function* () {
					const { workspace, tenant, row } = yield* find(params.exporter_id)
					const time = String(BigInt(yield* Clock.currentTimeMillis) * 1_000_000n)
					const span: TraceSpan = {
						traceId: Hex.encode(yield* random.randomBytes(16)),
						spanId: Hex.encode(yield* random.randomBytes(8)),
						name: "checkfu.test",
						kind: 1,
						startTimeUnixNano: time,
						endTimeUnixNano: time,
						attributes: [],
						status: { code: 0 },
					}
					const trace: SessionTurnTrace = {
						resourceSpans: [
							{
								resource: { attributes: [] },
								scopeSpans: [{ scope: { name: "checkfu" }, spans: [span] }],
							},
						],
					}
					const status = yield* (
						host?.sendTrace(
							workspace,
							row.id,
							row.config.endpoint,
							row.sealed,
							JSON.stringify(trace),
							row.config.protocol,
						) ?? Effect.succeed(null)
					)
					const outcome: ExportResult = {
						at: yield* Clock.currentTimeMillis,
						status: status !== null && status >= 200 && status < 300 ? "delivered" : "failed",
						http_status: status,
						attempt: 1,
					}
					yield* tenant.recordExport(workspace, row.id, outcome)
					return outcome
				}).pipe(handled),
			)
	}),
)
