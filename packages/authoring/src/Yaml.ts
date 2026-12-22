import * as Schema from "effect/Schema"
import * as YAML from "yaml"

const decodeMapping = Schema.decodeUnknownSync(Schema.JsonObject)

export const parseYamlMapping = (source: string): Schema.JsonObject => {
	const document = YAML.parseDocument(source, { logLevel: "error", stringKeys: true })
	const diagnostic = document.errors[0] ?? document.warnings[0]
	if (diagnostic !== undefined) {
		if (diagnostic.code === "MULTIPLE_DOCS") {
			const start = diagnostic.linePos?.[0]
			const location = start ? ` at line ${start.line}, column ${start.col}` : ""
			throw new Error(
				`Found multiple documents${location}. Expected one definition per file. Move the document after --- to a separate file.`,
			)
		}
		throw diagnostic
	}
	return decodeMapping(document.toJS({ maxAliasCount: 0 }))
}
