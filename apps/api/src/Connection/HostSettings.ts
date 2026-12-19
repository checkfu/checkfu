import type { SettingField } from "@checkfu/integrations/validate"

const isBareHost = (value: string): boolean => {
	if (!URL.canParse(`https://${value}`)) {
		return false
	}
	const { hostname, port } = new URL(`https://${value}`)
	return port === "" && hostname === value.toLowerCase()
}

/**
 * Why a host setting cannot name the service's host, naming that setting: its value carries a
 * scheme, a path or a port, or is no host name at all. Undefined when every given host setting is
 * a bare host.
 */
export const hostSettingProblem = (
	fields: ReadonlyArray<SettingField>,
	settings: Readonly<Record<string, string>>,
): string | undefined => {
	const field = fields.find(
		({ id, host }) =>
			host !== undefined && Object.hasOwn(settings, id) && !isBareHost(settings[id] ?? ""),
	)
	return field === undefined
		? undefined
		: `Enter the ${field.label} as a host name only${field.placeholder === undefined ? "" : `, such as ${field.placeholder}`}, without https:// or a path.`
}
