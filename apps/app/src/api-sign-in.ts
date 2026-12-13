import { apiOAuth, apiRequest, apiSetup } from "@checkfu/integrations/api"
import type { ApiOAuthOption } from "@checkfu/integrations/api"
import { catalog } from "@checkfu/integrations/catalog"

export const defaultSettings = (service: string): Record<string, string> =>
	Object.fromEntries(
		apiSetup(service)?.settings.map(({ id, default: value }) => [id, value ?? ""]) ?? [],
	)

export const signInOption = (
	service: string,
	settings: Readonly<Record<string, string>>,
): ApiOAuthOption | undefined => {
	try {
		return apiOAuth(service, settings).find(
			(option): option is ApiOAuthOption =>
				option.ready &&
				option.send.headers === undefined &&
				[" ", ","].includes(option.scopeSeparator) &&
				(option.refresh?.url === undefined || option.refresh.url === option.tokenUrl),
		)
	} catch {
		return undefined
	}
}

interface SignInBinding {
	readonly target: string
	readonly header: string
	readonly value: string
}

const bindingKey = ({ target, header, value }: SignInBinding) =>
	JSON.stringify([target, header.toLowerCase(), value])

const signInBinding = (service: string): SignInBinding | undefined => {
	const settings = defaultSettings(service)
	const option = signInOption(service, settings)
	if (option === undefined) {
		return undefined
	}
	try {
		const base = new URL(apiRequest(service, { method: "GET", path: "/" }, settings).url)
		base.pathname = base.pathname.replace(/\/$/u, "") || "/"
		return {
			target: base.href,
			header: option.send.header,
			value: option.send.value.replace("{access_token}", "{token}"),
		}
	} catch {
		return undefined
	}
}

let services: ReadonlyMap<string, string | null> | undefined

const signInServices = () => {
	if (services === undefined) {
		const found = new Map<string, string | null>()
		for (const { id, capabilities } of catalog) {
			const binding = capabilities.some(({ surface }) => surface === "api")
				? signInBinding(id)
				: undefined
			if (binding !== undefined) {
				const key = bindingKey(binding)
				found.set(key, found.has(key) ? null : id)
			}
		}
		services = found
	}
	return services
}

export const signInService = (binding: SignInBinding): string | null =>
	signInServices().get(bindingKey(binding)) ?? null
