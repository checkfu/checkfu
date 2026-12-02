import type {
	ProviderCredential,
	ProviderCredentialId,
	ProviderCredentialProvider,
} from "@checkfu/sdk/Schemas"
import { Schema } from "effect"
import { distinctOptionLabels } from "./option-labels.ts"

export const providerNames = {
	openai: "OpenAI",
	anthropic: "Anthropic",
	openrouter: "OpenRouter",
	deepseek: "DeepSeek",
} as const satisfies Record<ProviderCredentialProvider, string>
export const Provider = Schema.Literals([
	"openai",
	"anthropic",
	"openrouter",
	"deepseek",
] satisfies ReadonlyArray<ProviderCredentialProvider>)

export const isProviderCredentialId = (value: string): value is ProviderCredentialId =>
	/^pcrd_[0-9a-f]{32}$/u.test(value)
export const isProvider = (value: string): value is ProviderCredentialProvider =>
	Object.hasOwn(providerNames, value)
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

export async function listProviderCredentials(
	signal: AbortSignal,
): Promise<ReadonlyArray<CredentialChoice>> {
	const response = await fetch(providerCredentialsPath, {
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
		!body.data.every(isCredentialChoice)
	) {
		throw new Error("The provider credential list is invalid.")
	}
	return body.data.map(({ id, provider, display_name }) => ({ id, provider, display_name }))
}

export const writeProviderCredential = (
	id: ProviderCredentialId,
	body: {
		readonly provider: ProviderCredentialProvider
		readonly display_name: string
		readonly key: string
	},
	signal: AbortSignal,
) =>
	fetch(`${providerCredentialsPath}/${id}`, {
		signal,
		method: "PUT",
		mode: "same-origin",
		redirect: "error",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	})

export const revokeProviderCredential = (id: ProviderCredentialId, signal: AbortSignal) =>
	fetch(`${providerCredentialsPath}/${id}`, {
		signal,
		method: "DELETE",
		mode: "same-origin",
		redirect: "error",
	})
