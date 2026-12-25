import { clearAgentCreateDraftOnSignOut } from "./agent-create-draft-state.ts"
import { dashboardFetch } from "./dashboard-fetch.ts"

export const signIn = async (
	key: string,
): Promise<"ok" | "empty" | "rejected" | "oversized" | "limited" | "failed"> => {
	const response = await dashboardFetch("/auth/sign-in", {
		method: "POST",
		body: new URLSearchParams({ key }),
	})
	if (response.ok) {
		return "ok"
	}
	switch (response.status) {
		case 400:
			return "empty"
		case 401:
			return "rejected"
		case 413:
			return "oversized"
		case 429:
			return "limited"
		default:
			return "failed"
	}
}

export const signOut = async (): Promise<void> => {
	const response = await dashboardFetch("/auth/sign-out", { method: "POST" })
	if (!response.ok) {
		throw new Error(`Could not sign out (${response.status}). Try again.`)
	}
	clearAgentCreateDraftOnSignOut()
}
