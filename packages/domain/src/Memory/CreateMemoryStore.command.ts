import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { StoredResourceMetadata } from "../ResourceMetadata.ts"
import { StoredWorkspaceId, WorkspaceId } from "../Workspaces/WorkspaceTypes.ts"
import { MemoryStoreId } from "./MemoryStore.id.ts"
import { MemoryStoreDescription, MemoryStoreName } from "./MemoryTypes.ts"

export class MemoryStoreCreated extends Domain.Event("memory_store.created", {
	workspace_id: StoredWorkspaceId,
	name: MemoryStoreName,
	description: MemoryStoreDescription,
	metadata: StoredResourceMetadata,
}) {}

export class MemoryStoreAlreadyExists extends Domain.Rejection(
	"MemoryStoreAlreadyExists",
	{ memory_store_id: MemoryStoreId },
	{ httpApiStatus: 409, description: "A memory store with this id already exists." },
) {}

export class CreateMemoryStore extends Domain.Command("CreateMemoryStore", {
	input: {
		memory_store_id: MemoryStoreId,
		workspace_id: Schema.optionalKey(WorkspaceId),
		name: MemoryStoreName,
		description: MemoryStoreDescription,
		metadata: Schema.optionalKey(Schema.String),
	},
	events: [MemoryStoreCreated],
	rejects: [MemoryStoreAlreadyExists],
}) {}
