import * as Schema from "effect/Schema"
import { ABSOLUTE_MOUNT_PATH } from "./PathSegment.ts"

export const MAX_MEMORY_PATH_LENGTH = 256

export const MemoryPath = Schema.String.check(
	Schema.isMaxLength(MAX_MEMORY_PATH_LENGTH),
	Schema.isPattern(ABSOLUTE_MOUNT_PATH, { expected: "an absolute path such as /notes/todo.md" }),
)
export type MemoryPath = typeof MemoryPath.Type
