import * as Config from "effect/Config"
import * as Schema from "effect/Schema"

export const API_DOMAIN_ENV = "CHECKFU_API_DOMAIN"
export const MCP_DOMAIN_ENV = "CHECKFU_MCP_DOMAIN"

export const DETACH_ALL = "none"

/** @public */
export const Hostname = Schema.String.check(
	Schema.isMaxLength(253),
	Schema.isPattern(
		/^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z][A-Za-z0-9-]{0,61}[A-Za-z0-9]$/,
	),
)

const Setting = Schema.Union([Schema.Literal(""), Schema.Literal(DETACH_ALL), Hostname])
type Setting = typeof Setting.Type

const hostnameOf = (setting: Setting | undefined) =>
	setting === undefined || setting === "" || setting === DETACH_ALL
		? undefined
		: setting.toLowerCase()

const Settings = Schema.Struct({
	[API_DOMAIN_ENV]: Schema.optionalKey(Setting),
	[MCP_DOMAIN_ENV]: Schema.optionalKey(Setting),
}).check(
	Schema.makeFilter((settings) => {
		const api = hostnameOf(settings[API_DOMAIN_ENV])
		if (api !== undefined && api === hostnameOf(settings[MCP_DOMAIN_ENV])) {
			return {
				path: [MCP_DOMAIN_ENV],
				issue: `${API_DOMAIN_ENV} and ${MCP_DOMAIN_ENV} both name ${api}; a hostname can serve only one Worker`,
			}
		}
		return undefined
	}),
)

const toDomain = (setting: Setting | undefined): { readonly domain?: string | null } =>
	setting === undefined || setting === ""
		? {}
		: setting === DETACH_ALL
			? { domain: null }
			: { domain: setting }

export const customDomains = Config.schema(Settings).pipe(
	Config.map((settings) => ({
		api: toDomain(settings[API_DOMAIN_ENV]),
		mcp: toDomain(settings[MCP_DOMAIN_ENV]),
	})),
)
