import { describe, expect, it } from "@effect/vitest"
import * as Schema from "effect/Schema"
import {
	parseAgentDefinition,
	parseAutomationGraph,
	parseProjectDocument,
} from "../src/Document.ts"
import { ProjectLockfile } from "../src/Lockfile.ts"
import { parseYamlMapping } from "../src/Yaml.ts"

const decodeLockfile = Schema.decodeUnknownSync(ProjectLockfile)

const parsers: ReadonlyArray<readonly [string, (text: string) => unknown]> = [
	["parseYamlMapping", parseYamlMapping],
	["parseProjectDocument mapping", (text) => parseProjectDocument(text, "mapping")],
	["parseProjectDocument markdown", (text) => parseProjectDocument(text, "markdown")],
	["parseProjectDocument auto", (text) => parseProjectDocument(text, "auto")],
	["parseAgentDefinition", parseAgentDefinition],
	["parseAutomationGraph", parseAutomationGraph],
	["ProjectLockfile", decodeLockfile],
]

const valid = [
	"name: Example\nmodel: claude-sonnet\n",
	"---\nname: Example\nmodel: claude-sonnet\n---\n\nYou help.\n",
	'{"version":1,"base_url":"https://api.example.test","resources":{}}\n',
] as const

// A rejection is an Error the parser means to raise. A TypeError or RangeError is a parser bug
// reached by input the parser did not expect. The YAML library refuses an alias with a
// ReferenceError on purpose, so that one is a rejection.
const rejectsCleanly = (parse: (text: string) => unknown, text: string) => {
	try {
		parse(text)
	} catch (error) {
		expect(error).toBeInstanceOf(Error)
		expect(error).not.toBeInstanceOf(TypeError)
		expect(error).not.toBeInstanceOf(RangeError)
	}
}

describe("authoring parsers", () => {
	for (const [name, parse] of parsers) {
		it.prop(`${name} accepts or rejects any text`, [Schema.String], ([text]) => {
			rejectsCleanly(parse, text)
		})

		it.prop(
			`${name} accepts or rejects any edit of a valid document`,
			[Schema.Literals(valid), Schema.String, Schema.Int, Schema.Boolean],
			([document, edit, at, insert]) => {
				const index = Math.abs(at) % (document.length + 1)
				rejectsCleanly(
					parse,
					document.slice(0, index) + edit + document.slice(insert ? index : index + edit.length),
				)
			},
		)
	}
})
