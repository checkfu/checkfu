import type { ApiCalls } from "../../../api/src/ApiCalls.ts"
type Call = typeof ApiCalls.dashboardSession
export const dashboardSecret = "test-dashboard-secret-independent-of-credentials"
export const fixtureSessions = (key: string, workspace: string | null = null) => {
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
		if (!record || record.expires_at <= Date.now()) {
			return null
		}
		if (command.type === "inspect") {
			return { type: "active", id: record.id, workspace_id: workspace }
		}
		if (command.type === "list") {
			return {
				type: "sessions",
				sessions: Array.from(sessions.values()).filter((row) => row.expires_at > Date.now()),
			}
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

// Standalone HTTP fixtures have no private session binding. Resolve their
// fixture tokens here, at the boundary where the API would authenticate them.
export const fixtureApi = (key: string, backend: typeof globalThis.fetch) => {
	const dashboardSession = fixtureSessions(key)
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const request = new Request(input, init)
		const auth = request.headers.get("authorization")
		if (auth === null) {
			return backend(request)
		}
		if (
			!auth.startsWith("Bearer ") ||
			(await dashboardSession({ type: "inspect", token: auth.slice(7) }))?.type !== "active"
		) {
			return new Response(null, { status: 401 })
		}
		request.headers.set("authorization", "Bearer " + key)
		return backend(request)
	}
	return { dashboardSession, fetch }
}
