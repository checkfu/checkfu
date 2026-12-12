export const modelEventId = (
	sessionId: string,
	turn: number,
	startedAt: number,
	type: "agent.message" | "agent.thinking",
) => `sevt_${sessionId}_${type}_${turn}_${startedAt}`
