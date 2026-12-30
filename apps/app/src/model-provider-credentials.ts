import { pageCursor } from "./page-cursor.ts"
import type { ProviderCredentialId } from "@checkfu/sdk/Schemas"
import { Schema } from "effect"
import { distinctOptionLabels } from "./option-labels.ts"

import { isProvider, providerName, providerNames } from "./model-provider-names.ts"
import { dashboardFetch } from "./dashboard-fetch.ts"

export { isProvider, providerName } from "./model-provider-names.ts"

export const isProviderCredentialId = (value: string): value is ProviderCredentialId =>
	/^pcrd_[0-9a-f]{32}$/u.test(value)
export const Provider = Schema.Literals([...providerNames.keys()])
export const Credential = Schema.Struct({
	id: Schema.String,
	provider: Schema.String,
	display_name: Schema.String,
	provider_label: Schema.String,
	format: Schema.optionalKey(Schema.String),
})
export type CredentialChoice = typeof Credential.Type
const credentialLabel = ({ display_name, provider_label }: CredentialChoice) =>
	`${display_name} · ${provider_label}`
export const credentialLabels = (credentials: ReadonlyArray<CredentialChoice>) => {
	const labelFor = distinctOptionLabels(
		credentials.map((credential) => ({ id: credential.id, text: credentialLabel(credential) })),
	)
	return (credential: CredentialChoice) =>
		labelFor({ id: credential.id, text: credentialLabel(credential) })
}

const providerLabel = (provider: string, source: string, baseUrl: string) => {
	const host = URL.parse(baseUrl)?.host
	if (source === "indexed") {
		return `${provider} (indexed)`
	}
	if (source === "custom" && host !== undefined) {
		return `${provider} (custom, ${host})`
	}
	return source === "curated" || isProvider(provider) ? providerName(provider) : "unknown provider"
}

export function credentialChoice(entry: unknown): CredentialChoice | undefined {
	if (
		typeof entry !== "object" ||
		entry === null ||
		!("id" in entry) ||
		typeof entry.id !== "string" ||
		!isProviderCredentialId(entry.id) ||
		!("display_name" in entry) ||
		typeof entry.display_name !== "string"
	) {
		return undefined
	}
	const { id, display_name } = entry
	if (!("provider" in entry) || typeof entry.provider !== "string") {
		return { id, provider: "", display_name, provider_label: "unknown provider" }
	}
	const source = "source" in entry && typeof entry.source === "string" ? entry.source : ""
	const baseUrl = "base_url" in entry && typeof entry.base_url === "string" ? entry.base_url : ""
	const provider = entry.provider
	return {
		id,
		provider,
		display_name,
		provider_label: providerLabel(provider, source, baseUrl),
		...("format" in entry && typeof entry.format === "string" ? { format: entry.format } : {}),
	}
}

export const providerCredentialsPath = "/v1/provider_credentials"
const PAGE_LIMIT = 100

const readPage = async (page: string | null, signal: AbortSignal) => {
	const query = new URLSearchParams({ limit: String(PAGE_LIMIT) })
	if (page !== null) {
		query.set("page", page)
	}
	const response = await dashboardFetch(`${providerCredentialsPath}?${query}`, {
		signal,
		mode: "same-origin",
		redirect: "error",
		cache: "no-store",
	})
	if (!response.ok) {
		throw new Error("Provider credentials could not be loaded.")
	}
	const body: unknown = await response.json()
	if (
		typeof body !== "object" ||
		body === null ||
		!("data" in body) ||
		!Array.isArray(body.data) ||
		!("next_page" in body) ||
		(body.next_page !== null && typeof body.next_page !== "string")
	) {
		throw new Error("The provider credential list is invalid.")
	}
	return {
		data: body.data.flatMap((entry) => credentialChoice(entry) ?? []),
		next_page: body.next_page,
	}
}

export async function listProviderCredentials(
	signal: AbortSignal,
): Promise<ReadonlyArray<CredentialChoice>> {
	const credentials: Array<CredentialChoice> = []
	let page: string | null = null
	const advance = pageCursor()
	do {
		const next = await readPage(page, signal)
		credentials.push(...next.data)
		page = advance(next.next_page)
	} while (page !== null)
	return credentials
}

export const deleteProviderCredential = (id: ProviderCredentialId, signal: AbortSignal) =>
	dashboardFetch(`${providerCredentialsPath}/${id}`, {
		signal,
		method: "DELETE",
		mode: "same-origin",
		redirect: "error",
	})

export const apiMessage = (body: unknown) =>
	typeof body === "object" &&
	body !== null &&
	"error" in body &&
	typeof body.error === "object" &&
	body.error !== null &&
	"message" in body.error &&
	typeof body.error.message === "string"
		? body.error.message
		: null

/** Puts a new key under the same credential, once more when the first answer is lost. Returns what went wrong, or null. */
export const replaceProviderKey = async (
	id: string,
	key: string,
	signal: AbortSignal,
): Promise<string | null> => {
	const send = () =>
		dashboardFetch(`${providerCredentialsPath}/${id}`, {
			signal,
			method: "POST",
			mode: "same-origin",
			redirect: "error",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ key }),
		}).catch(() => undefined)
	const first = await send()
	const response = first === undefined || first.status >= 500 ? await send() : first
	if (response?.ok === true) {
		return null
	}
	return response === undefined || response.status >= 500
		? "Could not confirm the new key. Save it again."
		: (apiMessage(await response.json().catch(() => null)) ??
				(response.status === 401
					? "Sign in again, then save the key."
					: "Could not replace the key. Check it and try again."))
}
