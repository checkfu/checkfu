import { CheckfuApi } from "@checkfu/sdk/Api"
import { expect, it } from "@effect/vitest"
import * as Schema from "effect/Schema"
import * as OpenApi from "effect/http-api/OpenApi"

const Node = Schema.Struct({
	$ref: Schema.optionalKey(Schema.String),
	properties: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
	items: Schema.optionalKey(Schema.Unknown),
	additionalProperties: Schema.optionalKey(Schema.Unknown),
	prefixItems: Schema.optionalKey(Schema.Array(Schema.Unknown)),
	anyOf: Schema.optionalKey(Schema.Array(Schema.Unknown)),
	oneOf: Schema.optionalKey(Schema.Array(Schema.Unknown)),
	allOf: Schema.optionalKey(Schema.Array(Schema.Unknown)),
})
const isNode = Schema.is(Node)

const isOperation = Schema.is(
	Schema.Struct({
		operationId: Schema.String,
		requestBody: Schema.optionalKey(
			Schema.Struct({
				content: Schema.Record(Schema.String, Schema.Struct({ schema: Schema.Unknown })),
			}),
		),
	}),
)

const document = OpenApi.fromApi(CheckfuApi)

/** Where a request's body has a field with "file" in its name. */
const fileFieldsOf = (body: unknown) => {
	const found = new Set<string>()
	const seen = new Set<string>()
	const visit = (node: unknown, at: string): void => {
		if (!isNode(node)) {
			return
		}
		const component = node.$ref?.split("/").at(-1)
		if (component !== undefined && !seen.has(component)) {
			seen.add(component)
			visit(document.components.schemas[component], component)
		}
		for (const [name, field] of Object.entries(node.properties ?? {})) {
			if (/file/iu.test(name)) {
				found.add(`${at}.${name}`)
			}
			visit(field, `${at}.${name}`)
		}
		const parts = [
			node.items,
			node.additionalProperties,
			...(node.prefixItems ?? []),
			...(node.anyOf ?? []),
			...(node.oneOf ?? []),
			...(node.allOf ?? []),
		]
		for (const part of parts) {
			visit(part, at)
		}
	}
	visit(body, "body")
	return [...found].toSorted()
}

const AUTOMATION_NODES = [
	"AutomationEachNode.do.file_id",
	"AutomationEachNode.do.files",
	"AutomationNode.file_id",
	"AutomationNode.files",
	"AutomationNode.resources.file_id",
]

/** Requests that name a File which is used after they are answered. Each one calls `keepFile` for it. */
const KEEPS_THE_FILE = {
	"sessions.create": [
		"body.agent.profile",
		"body.initial_events.content.source.file_id",
		"body.resources.file_id",
	],
	"sessions.sendEvents": ["body.events.content.source.file_id"],
	"sessions.addResource": ["body.file_id"],
	"automations.create": [...AUTOMATION_NODES, "body.agent.profile", "body.resources.file_id"],
	"automations.update": [...AUTOMATION_NODES, "body.agent.profile", "body.resources.file_id"],
	"automations.saveDraft": [
		"AutomationDraftDocument.agent.profile",
		"AutomationDraftDocument.resources.file_id",
		...AUTOMATION_NODES,
	],
	"automations.testAutomation": AUTOMATION_NODES,
	"automations.testTools": AUTOMATION_NODES,
	"inbound_channels.create": ["body.resources.file_id"],
	"inbound_channels.send_message": ["body.files", "body.files.file_id"],
}

/** Requests that copy the File's bytes, or whose field holds no File of the workspace. */
const HOLDS_NO_FILE = {
	"artifacts.create": ["body.files", "body.files.file_id"],
	"artifacts.createVersion": ["body.files", "body.files.file_id"],
	"artifacts.createLink": ["body.file"],
	"automations.createBatchRun": ["body.agent.profile"],
	"environments.create": ["body.config.files"],
	"environments.importDockerfile": ["body.context_files", "body.dockerfile"],
	"environments.update": ["body.config.files"],
	"files.createUpload": ["body.filename"],
	"files.upload": ["body.file"],
	"runner.reportWork": ["body.stdout_file"],
	"sessions.createStatelessRun": ["body.agent.profile"],
}

// A new field turns this red. If it names a File that is used later, call `keepFile` where the
// request is handled, test that in Api.sessionImages.test.ts, and add it to the first list.
it("knows of every request field that can name a File whether the File is kept", () => {
	const found = Object.values(document.paths)
		.flatMap((path) => Object.values(path).filter(isOperation))
		.flatMap(({ operationId, requestBody }) => {
			const fields = [
				...new Set(
					Object.values(requestBody?.content ?? {}).flatMap(({ schema }) => fileFieldsOf(schema)),
				),
			]
			return fields.length === 0 ? [] : [[operationId, fields] as const]
		})
	const known = { ...KEEPS_THE_FILE, ...HOLDS_NO_FILE }
	expect(Object.fromEntries(found)).toEqual(
		Object.fromEntries(Object.entries(known).map(([id, fields]) => [id, fields.toSorted()])),
	)
})
