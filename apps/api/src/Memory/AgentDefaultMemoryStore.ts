import { LISTED } from "@checkfu/domain/Listing"
import { EMPTY_RESOURCE_METADATA } from "@checkfu/domain/ResourceMetadata"
import { MAX_MEMORY_STORE_NAME_LENGTH, MemoryStoreId } from "@checkfu/sdk/Schemas"
import type { AgentId, WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Digest from "effect/crypto/Digest"
import * as Effect from "effect/Effect"
import { ResourceEvents, announceSaved } from "../ResourceEvents.ts"
import { idempotentId, workspaceCreationScope } from "../ResourceIds.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import { memoryStoreListingRow } from "./MemoryStoreRecords.ts"

const AGENT_NOTES_FILE = "notes.md"

export const agentNotesInstructions = `Your own notes, kept from one session to the next. Read ${AGENT_NOTES_FILE} here before you start, and add to it what a later session should know.`

const NOTES_SUFFIX = " notes"

// UTF-16 length bounds the code points, so a name that fits by it fits the store's limit.
const storeName = (agentName: string): string =>
	agentName.length <= MAX_MEMORY_STORE_NAME_LENGTH - NOTES_SUFFIX.length
		? `${agentName}${NOTES_SUFFIX}`
		: `Agent${NOTES_SUFFIX}`

/** The agent's own memory store: one id per agent, made the first time a session asks for it; null once someone archived or deleted it. */
export const makeAgentDefaultMemoryStore = Effect.gen(function* () {
	const tenants = yield* TenantClient
	const digest = yield* Digest.Digest
	const publishEvent = announceSaved(yield* ResourceEvents)
	return (agentId: AgentId, agentName: string, workspaceId: WorkspaceId) =>
		Effect.gen(function* () {
			const id = MemoryStoreId.make(
				yield* idempotentId(digest, "memstore", [
					"agent-default-memory",
					...workspaceCreationScope(workspaceId),
					agentId,
				]),
			)
			const tenant = tenants.forTenant(workspaceId)
			// Registered again for a store that exists: v0.0.9 could be cut between the two.
			const [existing] = yield* Effect.all(
				[
					tenant.getMemoryStoreV2(id),
					tenants.directory.registerMemoryStoreDirectory(id, workspaceId),
				],
				{ concurrency: "unbounded" },
			)
			if (existing !== null) {
				return existing.status === "active" ? id : null
			}
			const created = yield* tenant.createMemoryStoreV2({
				id,
				workspace_id: workspaceId,
				name: storeName(agentName),
				description: `The notes of agent ${agentId}.`,
				metadata_json: EMPTY_RESOURCE_METADATA,
			})
			if (created.status !== "created") {
				const raced = yield* tenant.getMemoryStoreV2(id)
				return raced?.status === "active" ? id : null
			}
			yield* tenant.recordListingRows([memoryStoreListingRow(created.store, LISTED)], [])
			yield* publishEvent({
				event_id: `evt_memory_store_${id}_created`,
				event_type: "memory_store.created",
				resource_type: "memory_store",
				resource_id: id,
				workspace_id: workspaceId,
				occurred_at: created.store.created_at,
			})
			return id
		})
})
