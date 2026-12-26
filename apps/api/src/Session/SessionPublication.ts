import { LISTED, listingSearchKey } from "@checkfu/domain/Listing"
import { SessionId } from "@checkfu/domain/Session"
import type { WebhookEventPublication, WebhookPublicationEventType } from "@checkfu/domain/Webhook"
import { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import { lifecycleBoundary } from "../LifecycleBoundary.ts"
import type { TenantClientService } from "../Tenant/TenantClient.ts"
import { decodeSessionExtendedContext, decodeSessionResourcesJson } from "./SessionSnapshotCodec.ts"
import type { SessionSnapshot } from "./SessionStore.ts"

/**
 * Records a session's directory entry and lists it, both from the session's own stored state, so
 * the request that created it and the alarm that finishes it after a crash write the same rows.
 * False when the workspace is being deleted and took no more sessions: the caller deletes this one.
 */
export const publishSessionTo = (
	tenants: TenantClientService,
	snapshot: SessionSnapshot,
): Effect.Effect<boolean> =>
	Effect.gen(function* () {
		const { meta, details } = snapshot
		const sessionId = SessionId.make(meta.sessionId)
		const ext = decodeSessionExtendedContext(details.system_context_json)
		const links = [
			...decodeSessionResourcesJson(details.resources_json).flatMap((resource) =>
				resource.type === "memory_store"
					? [{ session_id: meta.sessionId, memory_store_id: resource.memory_store_id }]
					: [],
			),
			...ext.vault_ids.map((vault_id) => ({ session_id: meta.sessionId, vault_id })),
		]
		yield* lifecycleBoundary("create.directory", sessionId)
		yield* tenants.directory.registerSessionDirectory({
			session_id: meta.sessionId,
			workspace_id: meta.tenantId,
			agent_id: meta.agentId,
			environment_id: meta.environmentId,
		})
		yield* lifecycleBoundary("create.listing", sessionId)
		const listed = yield* tenants.forTenant(meta.tenantId).recordListingRows(
			[
				{
					kind: "session",
					id: meta.sessionId,
					workspace_id: meta.tenantId,
					created_at: meta.createdAt,
					agent_id: meta.agentId,
					status: LISTED,
					resource_created_at: null,
					resource_name_search: null,
					resource_name_version: null,
					session_agent_version: meta.agentVersion,
					session_title_search: listingSearchKey(details.title ?? ""),
					file_name_search: null,
					file_session_id: null,
					deployment_id: ext.automation_run?.automation_id ?? null,
					run_trigger: null,
					run_has_error: null,
					run_status: null,
					session_status: "idle",
					session_status_seq: meta.createdAt,
					session_requires_action: 0,
				},
			],
			links,
			true,
		)
		// An object still on the release before this one answers nothing.
		return listed !== false
	})

/**
 * The webhook announcing one session event. Its id is derived from the event, so the request that
 * publishes it and the alarm that retries it after a failure or a crash enqueue the same delivery.
 */
export const sessionWebhookEvent = (
	workspaceId: string,
	sessionId: string,
	event: { readonly seq: number; readonly occurred_at: number; readonly turn?: number },
	eventType: WebhookPublicationEventType,
): WebhookEventPublication => ({
	event_id: `evt_session_${sessionId}_${event.seq}`,
	event_type: eventType,
	resource_type: "session",
	resource_id: sessionId,
	occurred_at: event.occurred_at,
	workspace_id: WorkspaceId.make(workspaceId),
	...(event.turn === undefined ? {} : { turn: event.turn, data: { turn: event.turn } }),
})
