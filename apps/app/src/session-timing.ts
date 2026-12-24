import type { JsonSessionEvent } from "@checkfu/sdk/client"

export function toolElapsedOf(
	events: ReadonlyArray<JsonSessionEvent>,
): ReadonlyMap<string, number> {
	const starts = new Map<string, string | null>()
	const elapsed = new Map<string, number>()
	for (const event of events) {
		if (
			event.type === "agent.tool_use" ||
			event.type === "agent.mcp_tool_use" ||
			event.type === "agent.custom_tool_use"
		) {
			starts.set(event.tool_use_id, event.processed_at)
		}
		const id =
			event.type === "agent.tool_result" || event.type === "agent.mcp_tool_result"
				? event.tool_use_id
				: event.type === "user.custom_tool_result"
					? event.custom_tool_use_id
					: event.type === "user.tool_confirmation" && event.result === "deny"
						? event.tool_use_id
						: undefined
		if (id === undefined) {
			continue
		}
		const start = starts.get(id)
		starts.delete(id)
		if (start !== undefined && start !== null && event.processed_at !== null) {
			const ms = Date.parse(event.processed_at) - Date.parse(start)
			// The owner can record a settled call and its result in one command.
			if (Number.isFinite(ms) && ms > 0) {
				elapsed.set(id, ms)
			}
		}
	}
	return elapsed
}

export function turnElapsedOf(
	events: ReadonlyArray<JsonSessionEvent>,
	hasEarlier: boolean,
): ReadonlyMap<number, number> {
	const starts = new Map<number, string | null>()
	const elapsed = new Map<number, number>()
	for (const [index, event] of events.entries()) {
		if (event.type === "session.status_running" && !starts.has(event.turn)) {
			const previous = events[index - 1]
			// A queued turn can start immediately after the preceding turn ends.
			const startsTurn =
				previous?.seq === event.seq - 1 &&
				(previous.type === "user.message" ||
					(previous.type === "session.status_idle" &&
						previous.stop_reason.type !== "requires_action" &&
						previous.turn === event.turn - 1))
			if (!hasEarlier || startsTurn) {
				starts.set(event.turn, event.processed_at)
			}
		}
		if (event.type === "session.status_idle" && event.stop_reason.type !== "requires_action") {
			const start = starts.get(event.turn)
			if (start !== undefined && start !== null && event.processed_at !== null) {
				const ms = Date.parse(event.processed_at) - Date.parse(start)
				if (Number.isFinite(ms) && ms >= 0) {
					elapsed.set(event.turn, ms)
				}
			}
		}
	}
	return elapsed
}
