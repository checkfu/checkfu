import { MAX_EVENTS_BODY_BYTES } from "./Limits.ts"

// Partial batch receipts echo accepted input and add event and error metadata.
export const errorBodyLimit = (operationId?: string): number =>
	operationId === "sessions.events.send" ? MAX_EVENTS_BODY_BYTES + 64 * 1024 : 16 * 1024
