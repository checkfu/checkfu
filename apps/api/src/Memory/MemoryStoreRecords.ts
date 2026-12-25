import type { ARCHIVED, DELETED, LISTED } from "@checkfu/domain/Listing"
import { listingSearchKey } from "@checkfu/domain/Listing"
import type { TenantListingUpsertRow, TenantMemoryStoreRecord } from "../Tenant/TenantStore.ts"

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
