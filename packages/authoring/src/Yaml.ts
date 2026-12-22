import * as Schema from "effect/Schema"
import * as YAML from "yaml"

const decodeMapping = Schema.decodeUnknownSync(Schema.JsonObject)

export const yamlValue = <A>(document: YAML.Document, decode: (value: unknown) => A): A => {
	YAML.visit(document, {
		Alias: () => {
			throw new Error("YAML aliases are disabled. Repeat the value instead.")
		},
		Pair: (_index, pair) => {
			if (!YAML.isScalar(pair.key) || typeof pair.key.value !== "string") {
				throw new Error("Mapping keys must be strings. Quote a literal key.")
			}
		},
	})
	return decode(document.toJS({ maxAliasCount: 0 }))
}

export const parseYamlMapping = (source: string): Schema.JsonObject => {
	const document = YAML.parseDocument(source, { logLevel: "error", merge: false })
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
	return yamlValue(document, decodeMapping)
}
