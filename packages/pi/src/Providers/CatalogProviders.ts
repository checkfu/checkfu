import { providers } from "@checkfu/integrations/providers"
import type { ProviderDefinition } from "@checkfu/integrations/providers"
import { hasPublicHost } from "@checkfu/sdk/WebhookUrl"
import type { StoredProviderAddress } from "./Credentials.ts"
import { isWireFormat } from "./Types.ts"
import type { ProviderAuthSpec, ProviderSpec, WireFormat } from "./Types.ts"

/**
 * Paths the wire clients append to a model's base URL. Messages requests go to the beta
 * path from the Pi runtime and to the plain path from a harness that owns its request.
 */
const WIRE_REQUEST_PATHS = {
	"anthropic-messages": ["/v1/messages", "/v1/messages?beta=true"],
	"openai-responses": ["/responses"],
	"openai-completions": ["/chat/completions"],
} as const satisfies Record<WireFormat, ReadonlyArray<string>>

/** Paths that list a provider's models in each wire format: a read that proves a key and spends no tokens. */
const WIRE_MODELS_PATHS = {
	"anthropic-messages": "/v1/models",
	"openai-responses": "/models",
	"openai-completions": "/models",
} as const satisfies Record<WireFormat, string>

const DEFAULT_FORMAT_ORDER = [
	"openai-completions",
	"openai-responses",
	"anthropic-messages",
] as const

const KEY = "{key}"

export interface CatalogInferenceRoute {
	readonly url: string
	readonly header: string
	/** Header value template. `{key}` stands for the saved key. */
	readonly value: string
}

export interface CatalogProvider {
	readonly spec: ProviderSpec
	/** Every address a saved key for this provider may be sent to, and how. */
	readonly routes: ReadonlyArray<CatalogInferenceRoute>
	/** The provider's model list, read once with a key when it is saved. */
	readonly modelList: CatalogInferenceRoute
}

interface RunnableRoute {
	readonly format: WireFormat
	readonly baseUrl: string
	readonly header: string
	readonly value: string
	readonly auth: Exclude<ProviderAuthSpec, { readonly kind: "none" }>
}

const runnableRoute = (
	format: WireFormat,
	route: NonNullable<ProviderDefinition["routes"][WireFormat]>,
	definition: ProviderDefinition,
): RunnableRoute | undefined => {
	const { send } = route
	if (route.base_url.includes("{") || !("header" in send) || send.headers !== undefined) {
		return undefined
	}
	const { header, value } = send
	const key = {
		env: definition.environment,
		label: `${definition.name} API key`,
		...(definition.key_prefix === null ? {} : { keyPrefixes: [definition.key_prefix] }),
	}
	const bearer = header.toLowerCase() === "authorization"
	if (value !== (bearer ? `Bearer ${KEY}` : KEY)) {
		return undefined
	}
	return {
		format,
		baseUrl: route.base_url,
		header,
		value,
		auth: bearer ? { kind: "bearer", ...key } : { kind: "api_key_header", header, ...key },
	}
}

const joinPath = (baseUrl: string, path: string): string =>
	new URL(baseUrl.endsWith("/") ? baseUrl + path.slice(1) : baseUrl + path).href

const deriveProvider = (
	id: string,
	definition: ProviderDefinition,
): CatalogProvider | undefined => {
	const runnable: Array<RunnableRoute> = []
	for (const [format, route] of Object.entries(definition.routes)) {
		if (!isWireFormat(format)) {
			continue
		}
		const entry = runnableRoute(format, route, definition)
		if (entry === undefined) {
			return undefined
		}
		runnable.push(entry)
	}
	const preferred = DEFAULT_FORMAT_ORDER.flatMap((format) =>
		runnable.filter((entry) => entry.format === format),
	)[0]
	if (preferred === undefined) {
		return undefined
	}
	return {
		spec: {
			id,
			name: definition.name,
			source: "catalog",
			defaultFormat: preferred.format,
			// A provider has one base URL, so it runs the formats served there.
			formats: runnable.flatMap(({ format, baseUrl, header, value }) =>
				baseUrl === preferred.baseUrl && header === preferred.header && value === preferred.value
					? [format]
					: [],
			),
			baseUrl: preferred.baseUrl,
			auth: preferred.auth,
			resolveBareModelIds: false,
			allowUnlistedModels: true,
		},
		routes: runnable.flatMap(({ format, baseUrl, header, value }) =>
			WIRE_REQUEST_PATHS[format].map((path) => ({ url: joinPath(baseUrl, path), header, value })),
		),
		modelList: {
			url: joinPath(preferred.baseUrl, WIRE_MODELS_PATHS[preferred.format]),
			header: preferred.header,
			value: preferred.value,
		},
	}
}

/**
 * The catalog providers Pi can run with a saved key: every route in a wire format Pi speaks
 * has a fixed address and sends the key in one header.
 */
export const deriveCatalogProviders = (
	catalog: Readonly<Record<string, ProviderDefinition>>,
): ReadonlyMap<string, CatalogProvider> =>
	new Map(
		Object.entries(catalog).flatMap(([id, definition]) => {
			const derived = deriveProvider(id, definition)
			return derived === undefined ? [] : [[id, derived] as const]
		}),
	)

export const CATALOG_PROVIDERS = deriveCatalogProviders(providers)

/** One address and key placement saved with a workspace's provider credential. */
export interface StoredProviderRoute {
	readonly base_url: string
	readonly format: WireFormat
	readonly header: string
	readonly value: string
}

export const BEARER_KEY_ROUTE = { header: "Authorization", value: `Bearer ${KEY}` } as const

export const deriveStoredProvider = (
	id: string,
	route: StoredProviderRoute,
): CatalogProvider | undefined =>
	deriveProvider(id, {
		name: id,
		routes: {
			[route.format]: {
				base_url: route.base_url,
				send: { header: route.header, value: route.value },
			},
		},
		environment: `${id.toUpperCase().replaceAll("-", "_")}_API_KEY`,
		key_prefix: null,
	})

/**
 * The provider an address saved with a credential defines. The credential store sends the key
 * its own way, so the key placement of this provider is never used. An address without a public
 * host defines none, so the other providers of its workspace and session stay usable.
 */
export const storedProviderSpec = (
	id: string,
	address: StoredProviderAddress,
): ProviderSpec | undefined =>
	hasPublicHost(address.base_url)
		? deriveStoredProvider(id, { ...address, ...BEARER_KEY_ROUTE })?.spec
		: undefined

const CHAT_COMPLETIONS_PATH = WIRE_REQUEST_PATHS["openai-completions"][0]

/** The address a provider serves Chat Completions at, if it serves that format. */
export const chatCompletionsRoute = (
	provider: CatalogProvider | undefined,
): CatalogInferenceRoute | undefined =>
	provider?.spec.formats.includes("openai-completions") === true
		? provider.routes.find(({ url }) => url.endsWith(CHAT_COMPLETIONS_PATH))
		: undefined

export const catalogInferenceRoutes = (provider: string): ReadonlyArray<CatalogInferenceRoute> =>
	CATALOG_PROVIDERS.get(provider)?.routes ?? []
