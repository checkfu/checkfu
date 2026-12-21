import type { ApiCalls } from "../../../api/src/ApiCalls.ts"
type Call = typeof ApiCalls.dashboardSession
export const dashboardSecret = "test-dashboard-secret-independent-of-credentials"
export const fixtureSessions = (key: string) => {
	const sessions = new Map<string, { id: string; created_at: number; expires_at: number }>()
	return async (command: Call["args"]["Type"][0]): Promise<Call["result"]["Type"]> => {
		if (command.type === "open") {
			if (command.key !== key) {
				return null
			}
			const token = "cfds_" + crypto.randomUUID()
			const id = "dash_" + crypto.randomUUID()
			sessions.set(token, { id, created_at: Date.now(), expires_at: Date.now() + 3_600_000 })
			return { type: "opened", token, id }
		}
		const record = sessions.get(command.token)
		if (!record) {
			return null
		}
		if (command.type === "inspect") {
			return { type: "active", id: record.id, workspace_id: null }
		}
		if (command.type === "list") {
			return { type: "sessions", sessions: Array.from(sessions.values()) }
		}
		for (const [token, row] of sessions) {
			if (command.type === "revoke" && row.id === command.id) {
				sessions.delete(token)
				return { type: "revoked" }
			}
		}
		return null
	}
}
