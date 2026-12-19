import type { ARCHIVED, DELETED, LISTED } from "@checkfu/domain/Listing"
import { listingSearchKey } from "@checkfu/domain/Listing"
import { WebhookEvents } from "@checkfu/domain/Webhook"
import type { WebhookPublicationEventType } from "@checkfu/domain/Webhook"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import type { TenantListingUpsertRow, TenantMemoryStoreRecord } from "../Tenant/TenantStore.ts"
import { AutomationRunExecutor } from "../Workflow/AutomationRunExecutorService.ts"

export const memoryStoreListingRow = (
	record: TenantMemoryStoreRecord,
	status: typeof LISTED | typeof ARCHIVED | typeof DELETED,
): TenantListingUpsertRow => ({
	kind: "memory_store",
	id: record.id,
	workspace_id: record.workspace_id,
	created_at: record.created_at,
	agent_id: null,
	status,
	resource_created_at: record.created_at,
	resource_name_search: listingSearchKey(record.name),
	resource_name_version: record.configuration_version + 1,
	session_agent_version: null,
	session_title_search: null,
	file_name_search: null,
	file_session_id: null,
	deployment_id: null,
	run_trigger: null,
	run_has_error: null,
	run_status: null,
	session_status: null,
	session_status_seq: null,
	session_requires_action: null,
})

export type MemoryStoreEvent = {
	readonly event_id: string
	readonly event_type: WebhookPublicationEventType
	readonly resource_id: string
	readonly workspace_id: WorkspaceId
	readonly occurred_at: number
}

/** Publishes a memory store's event to webhooks and automations, whichever this deployment runs. */
export const makeMemoryStoreEvents = Effect.gen(function* () {
	const webhookEvents = Option.getOrUndefined(yield* Effect.serviceOption(WebhookEvents))
	const automationExecutor = Option.getOrUndefined(
		yield* Effect.serviceOption(AutomationRunExecutor),
	)
	return (input: MemoryStoreEvent) =>
		Effect.gen(function* () {
			if (webhookEvents !== undefined) {
				yield* webhookEvents
					.publish({
						event_id: input.event_id,
						event_type: input.event_type,
						resource_type: "memory_store",
						resource_id: input.resource_id,
						workspace_id: input.workspace_id,
						occurred_at: input.occurred_at,
					})
					.pipe(Effect.ignore)
			}
			if (automationExecutor !== undefined) {
				yield* automationExecutor.dispatchPlatformEvent({
					workspaceId: input.workspace_id,
					eventId: input.event_id,
					eventType: input.event_type,
					resourceId: input.resource_id,
					resourceType: "memory_store",
					occurredAt: input.occurred_at,
				})
			}
		})
})
