import { LISTED, listingSearchKey } from "@checkfu/domain/Listing"
import { SessionId } from "@checkfu/domain/Session"
import * as Effect from "effect/Effect"
import { lifecycleBoundary } from "../LifecycleBoundary.ts"
import type { TenantClientService } from "../Tenant/TenantClient.ts"
import { decodeSessionExtendedContext, decodeSessionResourcesJson } from "./SessionSnapshotCodec.ts"
import type { SessionSnapshot } from "./SessionStore.ts"

/**
 * Records a session's directory entry and lists it, both from the session's own stored state, so
 * the request that created it and the alarm that finishes it after a crash write the same rows.
 */
export const publishSessionTo = (
	tenants: TenantClientService,
	snapshot: SessionSnapshot,
): Effect.Effect<void> =>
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
		yield* tenants.forTenant(meta.tenantId).recordListingRows(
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
		)
	})
