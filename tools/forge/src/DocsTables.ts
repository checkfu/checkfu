import type { Forge } from "@cloudflare/forge"
import * as Schema from "effect/Schema"
import { buildSurfaceCatalog } from "./SurfaceCatalog.ts"
import type { GeneratedFile } from "./SurfaceCatalog.ts"

// Commands apps/cli registers by hand next to the generated ones; apps/cli/test/Docs.test.ts holds this to the CLI.
const handWrittenCliCommands = {
	artifacts: ["download"],
	files: ["upload", "download"],
	sessions: ["connect"],
	"sessions:workspace": ["download-file"],
}

const code = (values: Iterable<string>): string =>
	Array.from(values, (value) => `\`${value}\``).join(", ")

const table = (header: ReadonlyArray<string>, rows: Iterable<ReadonlyArray<string>>): string =>
	[header, header.map(() => ":---"), ...rows].map((cells) => `| ${cells.join(" | ")} |\n`).join("")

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
	]
}
