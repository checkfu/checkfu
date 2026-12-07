import { providerNames as catalogProviderNames } from "@checkfu/integrations/provider-names"
import type {
	ProviderCredential,
	ProviderCredentialId,
	ProviderCredentialProvider,
} from "@checkfu/sdk/Schemas"
import { Schema } from "effect"
import { distinctOptionLabels } from "./option-labels.ts"

export const providerNames = {
	openai: catalogProviderNames.openai,
	anthropic: catalogProviderNames.anthropic,
	openrouter: catalogProviderNames.openrouter,
	typesafe: "TypeSafe System One",
	deepseek: catalogProviderNames.deepseek,
} as const satisfies Record<ProviderCredentialProvider, string>

export const isProviderCredentialId = (value: string): value is ProviderCredentialId =>
	/^pcrd_[0-9a-f]{32}$/u.test(value)
export const isProvider = (value: string): value is ProviderCredentialProvider =>
	Object.hasOwn(providerNames, value)
export const Provider = Schema.Literals(Object.keys(providerNames).filter(isProvider))
export type CredentialChoice = Pick<ProviderCredential, "id" | "provider" | "display_name">
type CredentialLabel = Omit<CredentialChoice, "id"> & { readonly id: string }
const credentialLabel = ({ display_name, provider }: CredentialLabel) =>
	`${display_name} · ${providerNames[provider]}`
export const credentialLabels = (credentials: ReadonlyArray<CredentialLabel>) => {
	const labelFor = distinctOptionLabels(
		credentials.map((credential) => ({ id: credential.id, text: credentialLabel(credential) })),
	)
	return (credential: CredentialLabel) =>
		labelFor({ id: credential.id, text: credentialLabel(credential) })
}

function isCredentialChoice(entry: unknown): entry is CredentialChoice {
	return (
		typeof entry === "object" &&
		entry !== null &&
		"id" in entry &&
		typeof entry.id === "string" &&
		isProviderCredentialId(entry.id) &&
		"provider" in entry &&
		typeof entry.provider === "string" &&
		isProvider(entry.provider) &&
		"display_name" in entry &&
		typeof entry.display_name === "string"
	)
}
const providerCredentialsPath = "/v1/provider_credentials"
const PAGE_LIMIT = 100

const readPage = async (page: string | null, signal: AbortSignal) => {
	const query = new URLSearchParams({ limit: String(PAGE_LIMIT) })
	if (page !== null) {
		query.set("page", page)
	}
	const response = await fetch(`${providerCredentialsPath}?${query}`, {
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
		!body.data.every(isCredentialChoice) ||
		!("next_page" in body) ||
		(body.next_page !== null && typeof body.next_page !== "string")
	) {
		throw new Error("The provider credential list is invalid.")
	}
	return { data: body.data, next_page: body.next_page }
}

export async function listProviderCredentials(
	signal: AbortSignal,
): Promise<ReadonlyArray<CredentialChoice>> {
	const credentials: Array<CredentialChoice> = []
	let page: string | null = null
	do {
		const next = await readPage(page, signal)
		credentials.push(
			...next.data.map(({ id, provider, display_name }) => ({ id, provider, display_name })),
		)
		page = next.next_page
	} while (page !== null)
	return credentials
}

export async function createProviderCredential(
	body: {
		readonly provider: ProviderCredentialProvider
		readonly display_name: string
		readonly key: string
	},
	idempotencyKey: string,
	signal: AbortSignal,
): Promise<{ readonly status: number; readonly credential: CredentialChoice | null }> {
	const response = await fetch(providerCredentialsPath, {
		signal,
		method: "POST",
		mode: "same-origin",
		redirect: "error",
		headers: { "content-type": "application/json", "idempotency-key": idempotencyKey },
		body: JSON.stringify(body),
	})
	const created: unknown = response.ok ? await response.json().catch(() => null) : null
	return {
		status: response.status,
		credential: isCredentialChoice(created)
			? { id: created.id, provider: created.provider, display_name: created.display_name }
			: null,
	}
}

export const deleteProviderCredential = (id: ProviderCredentialId, signal: AbortSignal) =>
	fetch(`${providerCredentialsPath}/${id}`, {
		signal,
		method: "DELETE",
		mode: "same-origin",
		redirect: "error",
	})
