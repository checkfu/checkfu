import type Checkfu from "@checkfu/sdk"
import type { JsonSession, JsonSessionEvent } from "@checkfu/sdk"

export const sessionHistory = async (
	client: Checkfu,
	sessionId: string,
): Promise<{ readonly session: JsonSession; readonly events: ReadonlyArray<JsonSessionEvent> }> => {
	const session = await client.sessions.retrieve(sessionId)
	const history = await client.sessions.events.list(session.id)
	return { session, events: history.data }
}
