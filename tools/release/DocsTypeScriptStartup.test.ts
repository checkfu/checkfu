import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { expect, it } from "vitest"

const readExample = (file: string, name: string) => {
	const guide = readFileSync(new URL(file, import.meta.url), "utf8")
	const snippets = [...guide.matchAll(/^([ \t]*)```ts ([^\s]+)\n([\s\S]*?)\n\1```/gmu)]
	const match = snippets.find((entry) => entry[2]?.split(".")[0] === name)
	if (match?.[2] === undefined || match[3] === undefined) {
		throw new Error(`Missing TypeScript example ${name} in ${file}.`)
	}
	return { guide, name: match[2], source: match[3] }
}

const guide = "../../apps/docs/guides/publish-an-artifact.mdx"
const tsx = fileURLToPath(import.meta.resolve("tsx/cli"))

it.each([
	["../../apps/docs/quickstart.mdx", "quickstart"],
	[guide, "publish"],
	[guide, "dashboard"],
])("starts %s from its documented filename (%s)", { timeout: 25_000 }, (file, name) => {
	const example = readExample(file, name)
	const directory = mkdtempSync(join(tmpdir(), "checkfu-docs-tsx-"))
	try {
		const sdk = join(directory, "node_modules", "@checkfu", "sdk")
		mkdirSync(sdk, { recursive: true })
		writeFileSync(join(sdk, "package.json"), '{"type":"module","exports":"./index.js"}')
		writeFileSync(
			join(sdk, "index.js"),
			'export const ArtifactId = {}, PublicationAddress = {}; export default class { constructor() { console.log("SDK constructed"); process.exit(42) } }',
		)
		writeFileSync(join(directory, example.name), example.source)
		const connection = join(directory, "config.json")
		writeFileSync(
			connection,
			JSON.stringify({ url: "https://fixture.example.test", api_key: "ck_fixture" }),
			{ mode: 0o600 },
		)
		for (const manifest of [{ name: "docs-consumer" }, { name: "docs-consumer", type: "module" }]) {
			writeFileSync(join(directory, "package.json"), JSON.stringify(manifest))
			const result = spawnSync(process.execPath, [tsx, example.name], {
				cwd: directory,
				env: { ...process.env, CHECKFU_CONNECTION_FILE: connection },
				encoding: "utf8",
				timeout: 10_000,
			})
			expect(result.error).toBeUndefined()
			expect(result.status, result.stderr).toBe(42)
			expect(result.stdout.trim()).toBe("SDK constructed")
		}
		expect(example.guide).toContain(`npx tsx ${example.name}`)
	} finally {
		rmSync(directory, { recursive: true, force: true })
	}
})
