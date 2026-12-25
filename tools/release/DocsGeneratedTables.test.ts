import { existsSync, readFileSync } from "node:fs"
import { expect, it } from "vitest"

const docs = new URL("../../apps/docs/", import.meta.url)

it.each([
	["concepts/sessions.mdx", "## List Sessions", "SessionListFilters", "session-list-filters.mdx"],
	["reference/cli.mdx", "## Resource commands", "CliResourceCommands", "cli-resource-commands.mdx"],
	["reference/typescript-sdk.mdx", "## Resources", "SdkResources", "sdk-resources.mdx"],
	["reference/http-api.mdx", "## Idempotency", "IdempotencyKeys", "idempotency-keys.mdx"],
	[
		"reference/http-api.mdx",
		"## Request conventions",
		"PutAndPatchRoutes",
		"put-and-patch-routes.mdx",
	],
])("%s renders its generated table under %s", (page, heading, component, snippet) => {
	const source = readFileSync(new URL(page, docs), "utf8")
	expect(existsSync(new URL(`snippets/generated/${snippet}`, docs))).toBe(true)
	expect(source).toContain(`\nimport ${component} from "/snippets/generated/${snippet}"\n`)
	const section = source.split(`\n${heading}\n`)[1]?.split("\n## ")[0]
	expect(section).toContain(`\n<${component} />\n`)
})
