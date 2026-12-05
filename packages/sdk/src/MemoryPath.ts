import * as Schema from "effect/Schema"

const SEGMENT_CHAR = String.raw`[^/\\\u0000-\u001f\u007f-\u009f]`
const SEGMENT_START = String.raw`[^/\\.\u0000-\u001f\u007f-\u009f]`
const NAMED_SEGMENT = String.raw`(?:${SEGMENT_START}${SEGMENT_CHAR}*|\.${SEGMENT_START}${SEGMENT_CHAR}*|\.\.${SEGMENT_CHAR}+)`

export const ABSOLUTE_PATH = new RegExp(`^(?:/${NAMED_SEGMENT})+$`, "u")

export const MAX_MEMORY_PATH_LENGTH = 256

export const MemoryPath = Schema.String.check(
	Schema.isMaxLength(MAX_MEMORY_PATH_LENGTH),
	Schema.isPattern(ABSOLUTE_PATH, { expected: "an absolute path such as /notes/todo.md" }),
)
export type MemoryPath = typeof MemoryPath.Type
