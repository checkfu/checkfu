/** Select an approval without letting a family rule enable a tool or make it safe to replay. */
export const connectorRules = <
	Config extends {
		readonly name: string
		readonly match?: "prefix" | "exclude"
		readonly permission_policy?: { readonly type: string }
	},
>(
	configs: ReadonlyArray<Config> | undefined,
	name: string,
) => {
	let exact: Config | undefined
	let prefix: Config | undefined
	let exclusion: Config | undefined
	for (const config of configs ?? []) {
		if (config.match === "prefix") {
			if (name.startsWith(config.name) && (!prefix || prefix.name.length < config.name.length)) {
				prefix = config
			}
		} else if (config.name === name) {
			if (config.match === "exclude") {
				exclusion = config
			} else {
				exact ??= config
			}
		}
	}
	const rule = exact?.permission_policy === undefined ? (exclusion ?? prefix) : exact
	return { exact, rule }
}
