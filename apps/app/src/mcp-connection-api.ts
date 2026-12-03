import { Schema } from "effect"
import { McpPreview } from "../../api/src/Connection/McpPreview.ts"
import type { McpPreviewRequest } from "../../api/src/Connection/McpPreview.ts"

const decodePreview = Schema.decodeUnknownSync(McpPreview)

export const loadMcpPreview = async (input: McpPreviewRequest, signal: AbortSignal) => {
	const response = await fetch("/connections/tools", {
		method: "POST",
		body: new URLSearchParams(input),
		credentials: "same-origin",
		redirect: "error",
		signal,
	})
	if (!response.ok) {
		throw new Error("Tool preview is unavailable.")
	}
	return decodePreview(await response.json())
}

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
export const loadOAuthStatus = async (
	vault: string,
	credential: string,
	signal?: AbortSignal,
): Promise<string> => {
	const query = new URLSearchParams({ vault, credential })
	const response = await fetch(`/connections/status?${query}`, {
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
		? body.state
		: "unavailable"
}
export const startOAuthConnection = async (body: URLSearchParams, signal?: AbortSignal) => {
	const response = await fetch("/connections/start", {
		method: "POST",
		credentials: "same-origin",
		...(signal === undefined ? {} : { signal }),
		redirect: "error",
		body,
	})
	if (response.status === 401) {
		throw new Error("Sign in to the dashboard and try again.")
	}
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
