import type { Forge } from "@cloudflare/forge"
import { buildSurfaceCatalog } from "./SurfaceCatalog.ts"
import type { GeneratedFile } from "./SurfaceCatalog.ts"

// Commands apps/cli registers by hand next to the generated ones; apps/cli/test/Docs.test.ts holds this to the CLI.
const handWrittenCliCommands = {
	artifacts: ["download"],
	files: ["upload", "download"],
	sessions: ["connect"],
}

const code = (values: Iterable<string>): string =>
	Array.from(values, (value) => `\`${value}\``).join(", ")

const table = (
	header: readonly [string, string],
	rows: Iterable<readonly [string, string]>,
): string =>
	[header, [":---", ":---"], ...rows].map(([left, right]) => `| ${left} | ${right} |\n`).join("")

export const generateDocsTables = (forge: Forge): ReadonlyArray<GeneratedFile> => {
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
	]
}
