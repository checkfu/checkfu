import * as Clock from "effect/Clock"
import * as Digest from "effect/crypto/Digest"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { turnTrace, everyPage, REQUESTS_PAGE } from "../Http/TurnTrace.ts"
import type { TenantClientService } from "../Tenant/TenantClient.ts"
import type { SessionWorkspacesService } from "../Workspace/SessionWorkspaces.ts"
import type {
	SessionStore,
	SessionOutboxItem,
	SessionRunSummaryOutboxPayload,
} from "./SessionStore.ts"

const decode = Schema.decodeUnknownSync(
	Schema.fromJsonString(
		Schema.Struct({
			workspace: Schema.String,
			id: Schema.String,
			sessionId: Schema.String,
			turn: Schema.Int,
		}),
	),
)

/** Decide once per run and immutable destination, even when summary delivery repeats. */
export const queueTraces = (
	tenants: TenantClientService,
	store: SessionStore,
	run: SessionRunSummaryOutboxPayload,
) =>
	Effect.gen(function* () {
		const rows = yield* tenants.forTenant(run.workspaceId).listExporters(run.workspaceId)
		for (const row of rows) {
			if (!row.config.enabled || row.created > run.finishedAt || row.config.sample_rate === 0) {
				continue
			}
			const input = new TextEncoder().encode(JSON.stringify([row.id, run.runId]))
			const hash = yield* Effect.promise(() => crypto.subtle.digest("SHA-256", input))
			if (new DataView(hash).getUint32(0) / 4_294_967_296 < row.config.sample_rate) {
				store.enqueueTrace(run.workspaceId, run.sessionId, run.turn, row.id)
			}
		}
	})

/** Outbox rows hold only references. Deletion retires a destination before the next attempt. */
export const deliverTrace = (
	tenants: TenantClientService,
	store: SessionStore,
	item: SessionOutboxItem,
	send: SessionWorkspacesService["sendTrace"],
) =>
	Effect.gen(function* () {
		const { workspace, id, turn, sessionId } = decode(item.payloadJson)
		const tenant = tenants.forTenant(workspace)
		const [row] = yield* tenant.listExporters(workspace, id)
		if (!row?.config.enabled) {
			return true
		}
		const events = yield* Effect.promise(() => store.readTurnEvents(turn))
		if (events.length === 0) {
			return true
		}
		const requests = yield* everyPage((after) =>
			Effect.sync(() =>
				store.listModelRequests({
					turn,
					limit: REQUESTS_PAGE,
					...(after === undefined ? {} : { after }),
				}),
			),
		)
		const trace = yield* turnTrace(yield* Digest.Digest, { events, requests, sessionId, turn })
		const body = JSON.stringify(trace)
		const status = yield* (
			send?.(workspace, id, row.config.endpoint, row.sealed, body).pipe(
				Effect.orElseSucceed(() => null),
			) ?? Effect.succeed(null)
		)
		const attempt = item.attempts + 1
		const ok = status !== null && status >= 200 && status < 300
		const retry =
			!ok && attempt < 6 && (status === null || status === 408 || status === 429 || status >= 500)
		yield* tenant.recordExport(workspace, id, {
			status: ok ? "delivered" : retry ? "retrying" : "failed",
			http_status: status,
			attempt,
			at: yield* Clock.currentTimeMillis,
		})
		return !retry
	})
