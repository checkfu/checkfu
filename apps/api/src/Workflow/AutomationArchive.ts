import { ARCHIVED, listingSearchKey } from "@checkfu/domain/Listing"
import * as Effect from "effect/Effect"
import type { TenantListingUpsertRow } from "../Tenant/TenantStore.ts"
import type { TenantClientService } from "../Tenant/TenantClient.ts"
import type { AutomationStore } from "./AutomationStore.ts"

/** Build the searchable Tenant row for an Automation. */
export const makeAutomationListingRow = (input: {
	readonly id: string
	readonly workspace_id: string
	readonly created_at: number
	readonly name: string
	readonly revision: number
	readonly agent_id: string | null
	readonly status: number
	readonly parent_session_id?: string | null
}): TenantListingUpsertRow => ({
	kind: "automation",
	id: input.id,
	workspace_id: input.workspace_id,
	created_at: input.created_at,
	agent_id: input.agent_id,
	status: input.status,
	resource_created_at: input.created_at,
	resource_name_search: listingSearchKey(input.name),
	resource_name_version: input.revision,
	session_agent_version: null,
	session_title_search: null,
	file_name_search: null,
	file_session_id: input.parent_session_id ?? null,
	deployment_id: null,
	run_trigger: null,
	run_has_error: null,
	run_status: null,
	session_status: null,
	session_status_seq: null,
	session_requires_action: null,
})

/** Replay the archive projection using the latest local record. */
export const reconcileArchive = (store: AutomationStore, tenants: TenantClientService) =>
	Effect.gen(function* () {
		const config = store.getConfig()
		if (config?.status !== "archived") {
			return
		}
		const details = store.getDetails()
		const tenant = tenants.forTenant(config.tenantId)
		yield* tenant.clearAutomationResourceRefs(config.automationId)
		yield* tenant.recordListingRows(
			[
				makeAutomationListingRow({
					id: config.automationId,
					workspace_id: config.tenantId,
					created_at: config.createdAt,
					name: config.name,
					revision: details.revision,
					agent_id: details.agent_id === "" ? null : details.agent_id,
					status: ARCHIVED,
					parent_session_id: details.parent_session_id,
				}),
			],
			[],
		)
	})
