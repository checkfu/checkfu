import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { MemoryStoreId } from "./MemoryStore.id.ts"
import { MemoryStoreArchivedError } from "./MemoryStoreArchived.rejection.ts"
import { MemoryStoreNotFound } from "./MemoryStoreNotFound.rejection.ts"
import { MemoryStoreDescription, MemoryStoreName, NonNegativeInt } from "./MemoryTypes.ts"

export class MemoryStoreUpdated extends Domain.Event("memory_store.updated", {
	name: MemoryStoreName,
	description: MemoryStoreDescription,
	metadata: Schema.optionalKey(Schema.String),
}) {}

export class MemoryStoreConfigurationConflict extends Domain.Rejection(
	"MemoryStoreConfigurationConflict",
	{ memory_store_id: MemoryStoreId },
	{ httpApiStatus: 409, description: "The memory configuration changed." },
) {}

export class UpdateMemoryStore extends Domain.Command("UpdateMemoryStore", {
	input: {
		memory_store_id: MemoryStoreId,
		expected_configuration_version: Schema.optionalKey(NonNegativeInt),
		changes: Schema.Struct({
			name: Schema.optionalKey(MemoryStoreName),
			description: Schema.optionalKey(MemoryStoreDescription),
			metadata: Schema.optionalKey(Schema.String),
		}),
	},
	events: [MemoryStoreUpdated],
	rejects: [MemoryStoreNotFound, MemoryStoreArchivedError, MemoryStoreConfigurationConflict],
}) {}
