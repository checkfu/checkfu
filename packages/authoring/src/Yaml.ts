import * as Schema from "effect/Schema"
import * as YAML from "yaml"

const decodeMapping = Schema.decodeUnknownSync(Schema.JsonObject)

export const parseYamlMapping = (source: string): Schema.JsonObject => {
	const document = YAML.parseDocument(source, { logLevel: "error", stringKeys: true })
	const diagnostic = document.errors[0] ?? document.warnings[0]
	if (diagnostic !== undefined) {
		throw diagnostic
	}
	return decodeMapping(document.toJS({ maxAliasCount: 0 }))
}
