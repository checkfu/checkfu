import { actionDocument, actions, apiSetup, openApi } from "@checkfu/integrations/api"
import { catalog } from "@checkfu/integrations/catalog"
import type { CatalogEntry } from "@checkfu/integrations/catalog"
import { indexedConnectors } from "@checkfu/integrations/index"
import { mcpSetup } from "@checkfu/integrations/mcp-setup"
import type { McpSetup } from "@checkfu/integrations/mcp-setup"
import { providers } from "@checkfu/integrations/providers"
import type { ProviderDefinition } from "@checkfu/integrations/providers"
import { setupSteps } from "@checkfu/integrations/webhooks"
import { MAX_CREDENTIAL_DISPLAY_NAME_LENGTH } from "@checkfu/sdk/Schemas"
import { hostSettingProblem } from "./HostSettings.ts"
import { channelCreation, tokenChannel } from "../Incoming/CatalogChannels.ts"
import { tokenGrant } from "../Incoming/TokenChannels.ts"
import { catalogCredentialCheckable, checkCatalogCredential } from "./CatalogCredential.ts"

type Kind = "api" | "mcp" | "provider" | "channel"
type Tier = "curated" | "indexed"
type Setting = McpSetup["settings"][number]

interface Summary {
	readonly id: string
	readonly type: "catalog_entry"
	readonly name: string
	readonly domain: string | null
	readonly kinds: ReadonlyArray<Kind>
	readonly tier: Tier
	readonly categories: ReadonlyArray<string>
}

const surfaces = [
	["api", "connector", "api"],
	["mcp", "connector", "mcp"],
	["provider", "provider", "inference"],
	["channel", "channel", "channel"],
] as const

const kindsOf = ({ capabilities }: CatalogEntry): ReadonlyArray<Kind> =>
	surfaces.flatMap(([kind, capability, surface]) =>
		capabilities.some(
			(found) => found.supported && found.kind === capability && found.surface === surface,
		)
			? [kind]
			: [],
	)

const byName = (left: Summary, right: Summary) => {
	const a = left.name.toLowerCase()
	const b = right.name.toLowerCase()
	return a < b ? -1 : a > b ? 1 : left.id < right.id ? -1 : left.id > right.id ? 1 : 0
}

const curated: ReadonlyArray<Summary> = catalog
	.map((entry: CatalogEntry): Summary => ({
		id: entry.id,
		type: "catalog_entry",
		name: entry.name,
		domain: entry.domain ?? null,
		kinds: kindsOf(entry),
		tier: "curated",
		categories: entry.categories ?? [],
	}))
	.filter(({ kinds }) => kinds.length > 0)
	.toSorted(byName)

const curatedIds = new Set(catalog.map(({ id }) => id))
const indexedRecords = new Map(
	indexedConnectors.flatMap((record) =>
		record.status === "active" && !curatedIds.has(record.id) ? [[record.id, record] as const] : [],
	),
)
const indexed: ReadonlyArray<Summary> = [...indexedRecords.values()]
	.map(({ id, name, domain }): Summary => ({
		id,
		type: "catalog_entry",
		name,
		domain,
		kinds: ["mcp"],
		tier: "indexed",
		categories: [],
	}))
	.toSorted(byName)

const providerDefinitions = new Map<string, ProviderDefinition>(Object.entries(providers))
const entries = [...curated, ...indexed]
const summaries = new Map(entries.map((entry) => [entry.id, entry] as const))

export const listCatalog = (filter: {
	readonly query: string
	readonly kind: Kind | undefined
	readonly tier: Tier | undefined
}): ReadonlyArray<Summary> => {
	const text = filter.query.trim().toLowerCase()
	return entries.filter(
		({ id, name, domain, kinds, tier }) =>
			(filter.tier === undefined || tier === filter.tier) &&
			(filter.kind === undefined || kinds.includes(filter.kind)) &&
			(text === "" || [id, name, domain ?? ""].some((value) => value.toLowerCase().includes(text))),
	)
}

const setting = ({ id, label, help, placeholder, default: initial, choices }: Setting) => ({
	id,
	label,
	...(help === undefined ? {} : { help }),
	...(placeholder === undefined ? {} : { placeholder }),
	...(initial === undefined ? {} : { default: initial }),
	...(choices === undefined
		? {}
		: { choices: choices.map(({ value, label: text }) => ({ value, label: text })) }),
})

export const catalogEntry = (id: string) => {
	const summary = summaries.get(id)
	if (summary === undefined) {
		return null
	}
	const record = indexedRecords.get(id)
	if (summary.tier === "indexed") {
		return record === undefined
			? null
			: {
					...summary,
					mcp: {
						url: record.url,
						registration: record.registration,
						checked: record.checked,
						status: record.status,
					},
				}
	}
	const api = apiSetup(id)
	const mcp = mcpSetup(id)
	const provider = providerDefinitions.get(id)
	return {
		...summary,
		...(api === null
			? {}
			: {
					api: {
						settings: api.settings.map(setting),
						credentials: api.credentials.map(({ id: credential, label }) => ({
							id: credential,
							label,
							checkable: catalogCredentialCheckable(id, credential),
						})),
					},
				}),
		...(mcp === undefined
			? {}
			: {
					mcp: {
						url: mcp.url,
						settings: mcp.settings.map(setting),
						authentication: mcp.authentication.map((option) => ({
							kind: option.kind,
							label: option.label,
							...(option.permissions === undefined ? {} : { permissions: option.permissions }),
							...(option.kind === "oauth" && option.clientSetup !== undefined
								? { client_setup: option.clientSetup }
								: {}),
							...(option.kind === "header" ? { header: option.header, format: option.format } : {}),
						})),
					},
				}),
		...(provider === undefined
			? {}
			: {
					provider: {
						formats: Object.keys(provider.routes),
						settings: (provider.settings ?? []).map(setting),
					},
				}),
	}
}

/**
 * What creating a channel of a catalog entry takes, with the vendor's steps holding `{events_url}`
 * where the channel's receiver URL goes. Undefined when no channel can be created for the entry.
 */
export const catalogChannelRequirements = async (id: string) => {
	const creation = channelCreation(id)
	if (creation === null) {
		return undefined
	}
	// A token channel whose grant cannot be planned without settings takes them at create.
	const settings = tokenChannel(id) !== undefined && (await tokenGrant(id)) === null
	return {
		...creation,
		inputs: settings ? [...creation.inputs, "settings" as const] : creation.inputs,
		steps: setupSteps(id, { url: "{events_url}" }),
	}
}

const refused = (status: 400 | 404, message: string) => ({ refused: status, message })

type ApiSetup = NonNullable<ReturnType<typeof apiSetup>>

type CatalogOpenApiToolset =
	| ReturnType<typeof refused>
	| {
			readonly type: "openapi_toolset"
			readonly name: string
			readonly document: NonNullable<ReturnType<typeof actionDocument>>
	  }
	| {
			readonly type: "openapi_toolset"
			readonly name: string
			readonly document_url: string
			readonly base_url?: string
			readonly include?: {
				readonly operations?: NonNullable<ApiSetup["documentOperations"]>
				readonly path_item?: NonNullable<ApiSetup["documentPathItem"]>
				readonly omit_query_parameters?: NonNullable<ApiSetup["documentOmitQueryParameters"]>
				readonly response_schemas?: boolean
			}
	  }

// A curated API as an openapi_toolset tool definition: a document of its actions, or a reference
// to the service's own OpenAPI document.
export const catalogOpenApiToolset = (
	id: string,
	action: string | undefined,
	settings: Readonly<Record<string, string>>,
): CatalogOpenApiToolset => {
	const summary = summaries.get(id)
	if (summary === undefined) {
		return refused(404, `Catalog entry ${id} not found.`)
	}
	const api = summary.tier === "curated" ? apiSetup(id) : null
	if (api === null) {
		return refused(400, `${summary.name} has no API in the catalog.`)
	}
	const unknown = Object.keys(settings).find(
		(name) => !api.settings.some((field) => field.id === name && field.secret !== true),
	)
	if (unknown !== undefined) {
		return refused(400, `${summary.name} has no setting ${unknown}.`)
	}
	if (action !== undefined && !actions(id).some(({ name }) => name === action)) {
		return refused(400, `${summary.name} has no action ${action}.`)
	}
	const toolset = { type: "openapi_toolset" as const, name: id }
	try {
		const document = actionDocument(id, settings, action === undefined ? undefined : { action })
		if (document !== null) {
			return { ...toolset, document }
		}
		if (action !== undefined) {
			return refused(400, `The ${action} action of ${summary.name} has no OpenAPI description.`)
		}
		if (api.documentUrl === null) {
			return refused(400, `${summary.name} has no OpenAPI document. Name one of its actions.`)
		}
		const base = openApi(id, settings)?.baseUrl ?? null
		const include = {
			...(api.documentOperations === undefined ? {} : { operations: api.documentOperations }),
			...(api.documentPathItem === undefined ? {} : { path_item: api.documentPathItem }),
			...(api.documentOmitQueryParameters === undefined
				? {}
				: { omit_query_parameters: api.documentOmitQueryParameters }),
			...(api.documentResponseSchemas === false ? { response_schemas: false } : {}),
		}
		return {
			...toolset,
			document_url: api.documentUrl,
			...(base === null ? {} : { base_url: base }),
			...(Object.keys(include).length === 0 ? {} : { include }),
		}
	} catch (error) {
		return refused(400, error instanceof Error ? error.message : String(error))
	}
}

// A curated API as a connect page shows it. `credentials` holds the keys Checkfu can check and is
// empty for a service an end user can only sign in to.
export const connectService = (id: string) => {
	const summary = summaries.get(id)
	const api = summary?.tier === "curated" ? apiSetup(id) : null
	if (summary === undefined || api === null) {
		return null
	}
	const credentials = api.credentials.flatMap(({ id: credential, label }) =>
		catalogCredentialCheckable(id, credential) ? [{ id: credential, label }] : [],
	)
	return { id, name: summary.name, settings: api.settings.map(setting), credentials }
}

/** Why the settings given for a curated API cannot name its host, or undefined. */
export const connectSettingProblem = (id: string, settings: Readonly<Record<string, string>>) =>
	hostSettingProblem(apiSetup(id)?.settings ?? [], settings)

let services: ReadonlyArray<NonNullable<ReturnType<typeof connectService>>> | undefined

export const connectServices = () =>
	(services ??= curated.flatMap(({ id }) => connectService(id) ?? []))

const displayName = (name: string, account: string | null) => {
	if (account === null) {
		return name
	}
	const room = MAX_CREDENTIAL_DISPLAY_NAME_LENGTH - Array.from(name).length - 3
	return room < 1 ? name : `${name} (${Array.from(account).slice(0, room).join("")})`
}

export const checkedCatalogCredential = async (
	request: Parameters<typeof checkCatalogCredential>[0] & { readonly service: string },
	network: typeof fetch,
) => {
	const checked = await checkCatalogCredential(request, network)
	return checked.ok
		? {
				ok: true as const,
				auth: checked.auth,
				display_name: displayName(
					summaries.get(request.service)?.name ?? request.service,
					checked.account,
				),
			}
		: checked
}
