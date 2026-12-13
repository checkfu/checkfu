import type { ServiceDefinition } from "@checkfu/integrations/validate"
import { readWebhookKeys } from "@checkfu/integrations/webhooks"
import type { WebhookJwtOptions } from "@checkfu/integrations/webhooks"
import * as Base64Url from "effect/encoding/Base64Url"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import { tokenChannelServices } from "../generated/TokenChannelServices.ts"
import { JWT_BEARER_GRANT } from "../Connection/JwtBearer.ts"
import { catalogChannel } from "./CatalogChannels.ts"

export type KeySet = WebhookJwtOptions["keySet"]

export interface TokenGrant {
	readonly type: "client_credentials" | "jwt_bearer"
	readonly credential: string
	readonly tokenUrl: string
	readonly scopes: ReadonlyArray<string>
	readonly audience: string | null
}

const NETWORK_TIMEOUT_MS = 10_000

const services: Readonly<Record<string, (() => Promise<ServiceDefinition>) | undefined>> =
	tokenChannelServices

const decodeTokenHeader = Schema.decodeUnknownOption(
	Schema.fromJsonString(Schema.Struct({ kid: Schema.String })),
)

/** The `kid` a bearer token's header names. Untrusted: it only decides whether to refetch keys. */
export const tokenKeyId = (header: string | null): string | null => {
	const part = header === null ? undefined : /^Bearer ([A-Za-z0-9_-]{1,2048})\./iu.exec(header)?.[1]
	const decoded = part === undefined ? undefined : Base64Url.decodeString(part)
	return decoded === undefined || Result.isFailure(decoded)
		? null
		: (Option.getOrNull(decodeTokenHeader(decoded.success))?.kid ?? null)
}

// Workers reject `redirect: "error"`, so a redirect is refused here instead.
export const fetchWithoutRedirect = async (
	network: typeof fetch,
	request: Request,
): Promise<Response | null> => {
	try {
		const response = await network(new Request(request, { redirect: "manual" }))
		if (response.redirected || (response.status >= 300 && response.status < 400)) {
			await response.body?.cancel().catch(() => undefined)
			return null
		}
		return response
	} catch {
		return null
	}
}

export const fetchKeySet = async (
	network: typeof fetch,
	source: string,
	url: string,
	nowMs: number,
): Promise<KeySet | null> => {
	try {
		const response = await fetchWithoutRedirect(
			network,
			new Request(url, {
				headers: { accept: "application/json" },
				signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS),
			}),
		)
		return response === null ? null : await readWebhookKeys(source, response, { nowMs })
	} catch {
		return null
	}
}

const settingValue = (pattern: string | undefined, value: string | undefined) =>
	value !== undefined && (pattern === undefined || new RegExp(pattern, "u").test(value))

/**
 * How the host mints the bearer a token channel replies with, from the definition's reply
 * credential: a client secret held as Basic auth, or a service account key that signs an
 * assertion. `audience` names the setting tokens are addressed to; null when it is the client id.
 */
export const tokenGrant = async (
	source: string,
	settings: Readonly<Record<string, string>> = {},
): Promise<TokenGrant | null> => {
	const load = Object.hasOwn(services, source) ? services[source] : undefined
	const surface = catalogChannel(source)?.surface
	if (load === undefined || surface === undefined) {
		return null
	}
	const { reference } = await load()
	const { credential } = surface.reply
	const entry = Object.hasOwn(reference.credentials, credential)
		? reference.credentials[credential]
		: undefined
	const grantEntry =
		entry?.type === "jwt_bearer" ||
		(entry?.type === "client_credentials" &&
			(entry.client_auth === undefined || entry.client_auth === "client_secret_basic"))
			? entry
			: undefined
	if (grantEntry === undefined) {
		return null
	}
	const { type } = grantEntry
	const events = reference.surfaces.events
	const audienceField = /^\{credential\.([a-z][a-z0-9_]*)\}$/u.exec(
		events?.verify.audience ?? "",
	)?.[1]
	const audience = type === "jwt_bearer" ? (audienceField ?? null) : null
	if (type === "jwt_bearer" && audience === null) {
		return null
	}
	const audienceInput =
		audience === null
			? undefined
			: (events?.accepts ?? [])
					.map(({ credential: name }) =>
						Object.hasOwn(reference.credentials, name) ? reference.credentials[name] : undefined,
					)
					.flatMap((accepted) => (accepted?.type === "secret" ? accepted.fields : []))
					.find(({ id }) => id === audience)
	const fields = reference.settings ?? []
	if (
		Object.keys(settings).some(
			(id) => id !== audience && !fields.some((field) => field.id === id),
		) ||
		(audience !== null &&
			(audienceInput === undefined ||
				!settingValue(
					audienceInput.pattern,
					Object.hasOwn(settings, audience) ? settings[audience] : undefined,
				)))
	) {
		return null
	}
	let complete = true
	const address = grantEntry.token_url.replaceAll(/\{([^{}]+)\}/gu, (_, name: string) => {
		const field = fields.find(({ id }) => id === name)
		const value = Object.hasOwn(settings, name) ? settings[name] : field?.default
		if (field === undefined || value === undefined || !settingValue(field.pattern, value)) {
			complete = false
			return ""
		}
		return encodeURIComponent(value)
	})
	const url = complete ? URL.parse(address) : null
	return url?.protocol === "https:" &&
		url.username === "" &&
		url.password === "" &&
		url.search === "" &&
		url.hash === ""
		? { type, credential, tokenUrl: url.href, scopes: grantEntry.scopes ?? [], audience }
		: null
}

/** The token request for a grant; the credential path adds the client secret or the assertion. */
export const tokenRequest = (grant: TokenGrant, clientId: string) =>
	new Request(grant.tokenUrl, {
		method: "POST",
		headers: {
			accept: "application/json",
			"content-type": "application/x-www-form-urlencoded",
		},
		body: new URLSearchParams({
			...(grant.type === "jwt_bearer"
				? { grant_type: JWT_BEARER_GRANT }
				: { grant_type: "client_credentials", client_id: clientId }),
			...(grant.scopes.length === 0 ? {} : { scope: grant.scopes.join(" ") }),
		}).toString(),
	})
