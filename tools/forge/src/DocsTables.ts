import type { Forge } from "@cloudflare/forge"
import * as Schema from "effect/Schema"
import { buildSurfaceCatalog } from "./SurfaceCatalog.ts"
import type { GeneratedFile } from "./SurfaceCatalog.ts"

// Commands apps/cli registers by hand next to the generated ones; apps/cli/test/Docs.test.ts holds this to the CLI.
const handWrittenCliCommands = {
	artifacts: ["download"],
	files: ["upload", "download"],
	sessions: ["connect", "wait"],
	"sessions:workspace": ["download-file"],
}

const code = (values: Iterable<string>): string =>
	Array.from(values, (value) => `\`${value}\``).join(", ")

const table = (header: ReadonlyArray<string>, rows: Iterable<ReadonlyArray<string>>): string =>
	[header, header.map(() => ":---"), ...rows].map((cells) => `| ${cells.join(" | ")} |\n`).join("")

const sessionControls = ["page", "limit", "order", "include_archived"]
const sessionFilters = new Map([
	["agent_id", "Sessions created with this Agent."],
	["agent_version", "A specific version of the Agent named by `agent_id`."],
	["key", "Exact Session key. Omit `page` and all other filters. You can use `include_archived`."],
	["title", "A substring of the Session title."],
	["automation_id", "Sessions owned by this Automation."],
	["memory_store_id", "Sessions attached to this memory store."],
	["vault_id", "Sessions attached to this vault."],
	["statuses", "Repeat for multiple statuses. A Session can match any of them."],
	["requires_action", "Use `true` to find Sessions waiting for action."],
	["metadata", "Repeat `metadata=key=value` to require every pair."],
	["created_at[gt]", "Created after the timestamp."],
	["created_at[gte]", "Created at or after the timestamp."],
	["created_at[lt]", "Created before the timestamp."],
	["created_at[lte]", "Created at or before the timestamp."],
])

export const sessionFilterTable = (names: ReadonlyArray<string>): string => {
	const expected = new Set([...sessionControls, ...sessionFilters.keys()])
	const rows: Array<ReadonlyArray<string>> = []
	for (const name of names) {
		if (!expected.delete(name)) {
			throw new Error(`Unexpected GET /v1/sessions parameter: ${name}`)
		}
		const description = sessionFilters.get(name)
		if (description !== undefined) {
			rows.push([code([name]), description])
		}
	}
	if (expected.size > 0) {
		throw new Error(`Missing GET /v1/sessions parameters: ${[...expected].join(", ")}`)
	}
	return table(["Parameter", "Filters by"], rows)
}

const OpenApiPaths = Schema.fromJsonString(
	Schema.Struct({
		paths: Schema.Record(
			Schema.String,
			Schema.Record(
				Schema.String,
				Schema.Struct({
					summary: Schema.optionalKey(Schema.String),
					"x-checkfu-mcp": Schema.optionalKey(Schema.Unknown),
					"x-checkfu-access": Schema.optionalKey(
						Schema.Struct({
							principals: Schema.Array(Schema.String),
							key_scope: Schema.optionalKey(Schema.String),
							session_token_scopes: Schema.optionalKey(Schema.Array(Schema.String)),
						}),
					),
					parameters: Schema.optionalKey(
						Schema.Array(
							Schema.Struct({
								name: Schema.String,
								in: Schema.String,
								required: Schema.optionalKey(Schema.Boolean),
							}),
						),
					),
				}),
			),
		),
	}),
)

export const generateDocsTables = (
	forge: Forge,
	openApiJson: string,
): ReadonlyArray<GeneratedFile> => {
	const openApi = Schema.decodeSync(OpenApiPaths)(openApiJson)
	const { operations } = buildSurfaceCatalog(forge)

	const commands = new Map<string, Array<string>>()
	for (const { cliGroup, cliMethod } of operations) {
		if (cliGroup !== "") {
			commands.set(cliGroup, [...(commands.get(cliGroup) ?? []), cliMethod])
		}
	}
	for (const [group, extras] of Object.entries(handWrittenCliCommands)) {
		const generated = commands.get(group)
		if (generated === undefined) {
			throw new Error(`Hand-written CLI commands name the unknown group "${group}".`)
		}
		generated.push(...extras)
	}

	// Local client configuration has no HTTP resource.
	commands.set("mcp", ["add"])

	const resources = new Map<string, Set<string>>()
	for (const { operationId } of operations) {
		const [root, ...nested] = operationId.split(".").slice(0, -1)
		if (root === undefined) {
			continue
		}
		const subresources = resources.get(root) ?? new Set()
		resources.set(root, subresources)
		for (const [index] of nested.entries()) {
			subresources.add(nested.slice(0, index + 1).join("."))
		}
	}

	return [
		{
			path: "cli-resource-commands.mdx",
			content: table(
				["Group", "Commands"],
				Array.from(commands, ([group, verbs]) => [code([group]), code(verbs)] as const),
			),
		},
		{
			path: "sdk-resources.mdx",
			content: table(
				["Property", "Subresources"],
				Array.from(resources, ([root, nested]) => [code([root]), code(nested)] as const),
			),
		},
		{
			path: "session-list-filters.mdx",
			content: sessionFilterTable(
				(openApi.paths["/v1/sessions"]?.["get"]?.parameters ?? [])
					.filter((parameter) => parameter.in === "query")
					.map((parameter) => parameter.name),
			),
		},
		{
			path: "idempotency-keys.mdx",
			content: table(
				["Method", "Endpoint", "Key"],
				Object.entries(openApi.paths)
					.flatMap(([path, methods]) =>
						Object.entries(methods).flatMap(([method, { parameters }]) =>
							(parameters ?? [])
								.filter((p) => p.in === "header" && p.name.toLowerCase() === "idempotency-key")
								.map((p) => [
									code([method.toUpperCase()]),
									code([path]),
									p.required === true ? "Required" : "Optional",
								]),
						),
					)
					.sort(([, left = ""], [, right = ""]) => left.localeCompare(right)),
			),
		},
		{
			path: "api-access.mdx",
			content: table(
				["Method", "Endpoint", "Callers", "Named key scope", "Session token scopes"],
				Object.entries(openApi.paths)
					.flatMap(([path, methods]) =>
						Object.entries(methods).flatMap(([method, operation]) => {
							const access = operation["x-checkfu-access"]
							if (access === undefined) {
								throw new Error(`${method.toUpperCase()} ${path} has no x-checkfu-access.`)
							}
							return [
								[
									code([method.toUpperCase()]),
									code([path]),
									code(access.principals),
									access.key_scope === undefined ? "" : code([access.key_scope]),
									access.session_token_scopes === undefined
										? ""
										: code(access.session_token_scopes),
								],
							]
						}),
					)
					.sort(
						([leftMethod = "", left = ""], [rightMethod = "", right = ""]) =>
							left.localeCompare(right) || leftMethod.localeCompare(rightMethod),
					),
			),
		},
		{
			path: "mcp-excluded-operations.mdx",
			content: table(
				["Method", "Endpoint", "Operation"],
				Object.entries(openApi.paths)
					.flatMap(([path, methods]) =>
						Object.entries(methods).flatMap(([method, operation]) =>
							operation["x-checkfu-mcp"] === false
								? [[code([method.toUpperCase()]), code([path]), operation.summary ?? ""]]
								: [],
						),
					)
					.sort(
						([leftMethod = "", left = ""], [rightMethod = "", right = ""]) =>
							left.localeCompare(right) || leftMethod.localeCompare(rightMethod),
					),
			),
		},
		{
			path: "put-and-patch-routes.mdx",
			content: table(
				["Method", "Endpoint"],
				Object.entries(openApi.paths)
					.flatMap(([path, methods]) =>
						Object.keys(methods)
							.filter((method) => method === "put" || method === "patch")
							.map((method) => [code([method.toUpperCase()]), code([path])]),
					)
					.sort(
						([leftMethod = "", left = ""], [rightMethod = "", right = ""]) =>
							left.localeCompare(right) || leftMethod.localeCompare(rightMethod),
					),
			),
		},
	]
}
