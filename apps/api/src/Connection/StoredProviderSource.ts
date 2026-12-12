import { indexedProviders } from "@checkfu/integrations/index"
import { indexedProvider } from "@checkfu/integrations/providers"
import { fromForm } from "@checkfu/integrations/validate"
import type { CredentialSend } from "@checkfu/integrations/validate"
import type { ProviderCredentialDefinition } from "@checkfu/sdk/Api"

interface SourceRoute {
	readonly base_url: string
	readonly format: string
	readonly header: string
	readonly value: string
}

const sent = (
	base_url: string,
	format: string,
	send: CredentialSend | undefined,
): SourceRoute | undefined =>
	send !== undefined && "header" in send && send.headers === undefined
		? { base_url, format, header: send.header, value: send.value }
		: undefined

export const isIndexedProvider = (id: string): boolean =>
	indexedProviders.some((record) => record.id === id)

export const indexedProviderRoute = (id: string): SourceRoute | undefined => {
	const record = indexedProviders.find((item) => item.id === id && item.status === "active")
	if (record === undefined) {
		return undefined
	}
	const route = indexedProvider(record).routes[record.format]
	return route === undefined ? undefined : sent(route.base_url, record.format, route.send)
}

/** Returns the reason as text when the form's own rules refuse the values. */
export const describedProviderRoute = (
	id: string,
	definition: ProviderCredentialDefinition,
): SourceRoute | string => {
	try {
		const spoken = fromForm("provider", {
			id,
			name: definition.name,
			base_url: definition.base_url,
			format: definition.format,
			...(definition.auth?.type === "header"
				? { auth: "header", header: definition.auth.name }
				: { auth: "bearer" }),
			models: "none",
		}).reference.speaks[0]
		return (
			(spoken === undefined ? undefined : sent(spoken.base_url, spoken.format, spoken.send)) ??
			"The provider definition names no single key header."
		)
	} catch (error) {
		return error instanceof Error ? error.message : "The provider definition is not valid."
	}
}
