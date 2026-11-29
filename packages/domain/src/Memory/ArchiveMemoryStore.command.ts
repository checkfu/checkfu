import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { MemoryStoreConfigurationConflict } from "./UpdateMemoryStore.command.ts"
import { NonNegativeInt } from "./MemoryTypes.ts"
import { MemoryStoreId } from "./MemoryStore.id.ts"
import { MemoryStoreNotFound } from "./MemoryStoreNotFound.rejection.ts"

export class MemoryStoreArchived extends Domain.Event("memory_store.archived") {}

export class ArchiveMemoryStore extends Domain.Command("ArchiveMemoryStore", {
	input: {
		memory_store_id: MemoryStoreId,
		expected_configuration_version: Schema.optionalKey(NonNegativeInt),
	},
	events: [MemoryStoreArchived],
	rejects: [MemoryStoreNotFound, MemoryStoreConfigurationConflict],
}) {}
