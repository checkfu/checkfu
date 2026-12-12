import type { ConversationId, ToolRegistration } from "@earendil-works/pi-durable"

// Pi brands its ids without constructors and reads only the name of a filtered tool.
/** Brands a numeric conversation identifier as a Pi `ConversationId`. */
export const conversationIdOf = (id: number): ConversationId => id as ConversationId

/** Constructs a minimal `ToolRegistration` stub carrying only the tool name for filter matching. */
export const filteredTool = (name: string): ToolRegistration =>
	({ name }) as unknown as ToolRegistration
