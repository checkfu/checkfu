import { apiOAuth, apiRequest } from "@checkfu/integrations/api"
import { sendProblem } from "@checkfu/sdk/CredentialTarget"
import type { CredentialAuth } from "@checkfu/sdk/Schemas"
import { parsePublicHttpsWebhookUrl } from "@checkfu/sdk/WebhookUrl"
import { catalogEntry, listCatalog } from "./Catalog.ts"
import type { ApiAuthorization } from "./OAuthCalls.ts"
import { oauthEndpoint, oauthScopes } from "./OAuthHttp.ts"

export interface ApiSignIn {
	readonly name: string
	readonly auth: CredentialAuth
	readonly api: ApiAuthorization
	readonly scopes: ReadonlyArray<string>
	readonly separator: string
	readonly lifetime: number | null
}

const targetOf = (service: string, settings: Readonly<Record<string, string>>) => {
	const base = new URL(apiRequest(service, { method: "GET", path: "/" }, settings).url)
	base.pathname = base.pathname.replace(/\/$/u, "") || "/"
	return base
}

/** Whether another catalog service has the same address, so that a credential for it can be either's. */
export const sharesTarget = (
	service: string,
	settings: Readonly<Record<string, string>>,
	target: string,
): boolean =>
	listCatalog({ query: "", kind: "api", tier: "curated" }).some(
		({ id }) =>
			id !== service &&
			[{}, settings].some((given) => {
				try {
					return targetOf(id, given).href === target
				} catch {
					return false
				}
			}),
	)

/** The settings that a service's OAuth addresses are built from, when `settings` lacks one of them. */
export const signInNeeds = (
	service: string,
	settings: Readonly<Record<string, string>>,
): ReadonlyArray<string> =>
	apiOAuth(service, settings).flatMap((option) => (option.ready ? [] : option.needs))

export const apiSignIn = (
	service: string,
	settings: Readonly<Record<string, string>>,
): ApiSignIn | null => {
	const entry = catalogEntry(service)
	if (entry === null || entry.tier !== "curated" || !entry.kinds.includes("api")) {
		return null
	}
	try {
		const option = apiOAuth(service, settings).find(
			(candidate) =>
				candidate.ready &&
				candidate.send.headers === undefined &&
				(candidate.scopeSeparator === " " || candidate.scopeSeparator === ",") &&
				(candidate.refresh?.url === undefined || candidate.refresh.url === candidate.tokenUrl),
		)
		if (option === undefined || !option.ready) {
			return null
		}
		const base = targetOf(service, settings)
		const send: CredentialAuth["send"] = {
			type: "header",
			name: option.send.header,
			value: option.send.value.replace("{access_token}", "{token}"),
		}
		if (parsePublicHttpsWebhookUrl(base.href) === null || sendProblem(send) !== undefined) {
			return null
		}
		return {
			name: entry.name,
			auth: { type: "static_secret", scope: { match: "prefix", targets: [base.href] }, send },
			api: {
				authorization_endpoint: oauthEndpoint(option.authorizationUrl).href,
				token_endpoint: oauthEndpoint(option.tokenUrl).href,
				client_auth: option.clientAuth,
				scope: oauthScopes(option.scopes.join(" ")).join(" "),
				params: option.authorizationParams,
				...(option.scopeSeparator === "," ? { scope_separator: "," as const } : {}),
				...(option.refresh?.includeRedirectUri === true ? { refresh_redirect: true as const } : {}),
			},
			scopes: option.scopes,
			separator: option.scopeSeparator,
			lifetime: option.refresh?.defaultLifetimeSeconds ?? null,
		}
	} catch {
		return null
	}
}
