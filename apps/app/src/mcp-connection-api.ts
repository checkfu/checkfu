import { dashboardFetch } from "./dashboard-fetch.ts"
import { refuseOtherKey } from "./other-key.ts"

export const oauthReasons = new Map([
	[
		"client_required",
		"This server requires an OAuth client ID. Enter the client details below and try again.",
	],
	[
		"already_exists",
		"This server already has a credential in this vault. Connect using that credential below.",
	],
	["invalid_server", "Enter a public HTTPS MCP server URL."],
	["unavailable", "This credential is unavailable. Refresh the vault and try again."],
	["changed", "This credential changed while connecting. Try again."],
])

export const oauthStatusLabels = new Map([
	["connected", "Connected"],
	["refreshing", "Connected"],
	["authorizing", "Awaiting sign-in"],
	["reconnect", "Sign-in required"],
])
const oauthFailureSentences = new Map([
	["client_rejected", "The provider no longer recognises this app. Reconnect to register again."],
	[
		"grant_changed",
		"The provider changed what this sign-in allows. Reconnect to approve it again.",
	],
	[
		"no_refresh_token",
		"This sign-in expired and the provider gave no way to renew it. Reconnect to continue.",
	],
	["attempt_failed", "The last sign-in did not finish. Reconnect to try again."],
	["refresh_unconfirmed", "The renewed sign-in could not be saved. Reconnect to continue."],
	[
		"unrecognised",
		"The provider refused to renew this sign-in. Reconnect if this keeps happening.",
	],
])
export const oauthFailureSentence = (state: string, reason: string | null): string | null =>
	reason === null
		? null
		: (oauthFailureSentences.get(reason) ??
			(state === "reconnect" ? "The provider ended this sign-in. Reconnect to continue." : null))
export const loadOAuthStatus = async (vault: string, credential: string, signal?: AbortSignal) => {
	const query = new URLSearchParams({ vault, credential })
	const response = await dashboardFetch(`/connections/status?${query}`, {
		credentials: "same-origin",
		...(signal === undefined ? {} : { signal }),
		cache: "no-store",
	})
	if (!response.ok) {
		throw new Error("Connection status is unavailable.")
	}
	const body: unknown = await response.json()
	return typeof body === "object" &&
		body !== null &&
		"state" in body &&
		typeof body.state === "string"
		? {
				state: body.state,
				managedByApi: "managed_by" in body && body.managed_by === "api",
				reason: "reason" in body && typeof body.reason === "string" ? body.reason : null,
			}
		: { state: "unavailable", managedByApi: false, reason: null }
}
export const startOAuthConnection = async (body: URLSearchParams, signal?: AbortSignal) => {
	const response = await dashboardFetch("/connections/start", {
		method: "POST",
		credentials: "same-origin",
		...(signal === undefined ? {} : { signal }),
		redirect: "error",
		body,
	})
	if (response.status === 401) {
		throw new Error("Sign in to the dashboard and try again.")
	}
	refuseOtherKey(response)
	if (response.status !== 200 && response.status !== 409) {
		throw new Error("The connection could not be started. Try again.")
	}
	const result: unknown = await response.json()
	if (typeof result !== "object" || result === null || !("type" in result)) {
		throw new Error("The connection could not be started. Try again.")
	}
	const credential =
		"credential_id" in result && typeof result.credential_id === "string"
			? result.credential_id
			: undefined
	if (result.type === "redirect" && "url" in result && typeof result.url === "string") {
		return { type: "redirect" as const, url: result.url, credential }
	}
	return {
		type: "refused" as const,
		credential,
		reason: "reason" in result && typeof result.reason === "string" ? result.reason : "failed",
		redirect:
			"redirect_uri" in result && typeof result.redirect_uri === "string"
				? result.redirect_uri
				: undefined,
	}
}
