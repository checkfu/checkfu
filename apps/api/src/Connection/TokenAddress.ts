import type { SettingField } from "@checkfu/integrations/validate"

export const settingValue = (pattern: string | undefined, value: string | undefined) =>
	value !== undefined && (pattern === undefined || new RegExp(pattern, "u").test(value))

/**
 * A catalog token address with each `{setting}` filled from the given values or the setting's
 * default. Null when a setting is unknown, missing or refused by its pattern, or the result is
 * not a plain HTTPS address.
 */
export const tokenAddress = (
	template: string,
	fields: ReadonlyArray<SettingField>,
	settings: Readonly<Record<string, string>>,
): string | null => {
	let complete = true
	const address = template.replaceAll(/\{([^{}]+)\}/gu, (_, name: string) => {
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
		? url.href
		: null
}
