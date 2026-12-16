import { spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"

it("uses the selected deployment record and stops before constructing the SDK on invalid input", async () => {
	const document = await readFile(
		new URL("../../apps/docs/quickstart.mdx", import.meta.url),
		"utf8",
	)
	const example = /```ts quickstart\.m?ts\r?\n([\s\S]*?)\r?\n\s*```/u.exec(document)?.[1]
	const setup = example?.slice(
		example.indexOf("import { readFile }"),
		example.indexOf("const client ="),
	)
	expect(setup).toContain("async function readConnection()")
	const directory = await mkdtemp(join(tmpdir(), "checkfu-quickstart-"))
	try {
		const selected = join(directory, "second deployment", "config.json")
		const defaultRecord = join(directory, "default", "config.json")
		await mkdir(join(directory, "second deployment"))
		await mkdir(join(directory, "default"))
		const primary = { url: "https://new-deployment.example.test", api_key: randomUUID() }
		const old = { url: "https://old-deployment.example.test", api_key: randomUUID() }
		const malformedKeyMarker = randomUUID()
		await writeFile(selected, JSON.stringify(primary), { mode: 0o600 })
		await writeFile(defaultRecord, JSON.stringify(old), { mode: 0o600 })
		const script = join(directory, "check.mts")
		await writeFile(
			script,
			`${setup ?? ""}\nconst result = await readConnection()\nprocess.stdout.write(JSON.stringify({ selected: result.baseURL === process.env.EXPECTED_URL && result.apiKey === process.env.EXPECTED_KEY }))\n`,
		)
		const run = (record: string, expected = primary) => {
			const result = spawnSync("bun", [script], {
				cwd: directory,
				encoding: "utf8",
				timeout: 5000,
				env: {
					PATH: process.env["PATH"],
					CHECKFU_CONNECTION_FILE: record,
					EXPECTED_URL: expected.url,
					EXPECTED_KEY: expected.api_key,
					CHECKFU_BASE_URL: old.url,
					CHECKFU_API_KEY: old.api_key,
				},
			})
			expect(
				[primary.api_key, old.api_key, malformedKeyMarker].every(
					(key) => !`${result.stdout}${result.stderr}`.includes(key),
				),
			).toBe(true)
			return result
		}
		for (const result of [run(selected), run(defaultRecord, old)]) {
			expect(result.status).toBe(0)
			expect(result.stdout).toBe('{"selected":true}')
		}
		const invalid = join(directory, "invalid.json")
		for (const contents of [
			"{",
			JSON.stringify({ url: primary.url }),
			JSON.stringify({ ...primary, api_key: "   " }),
			JSON.stringify({ ...primary, api_key: `${malformedKeyMarker}\r\ninjected` }),
			JSON.stringify({ ...primary, api_key: `${malformedKeyMarker}\n` }),
			JSON.stringify({ ...primary, api_key: `${malformedKeyMarker}é` }),
			JSON.stringify({ ...primary, url: "file:///local" }),
			JSON.stringify({ ...primary, url: "https://fixture.example.test/?token=unexpected" }),
			JSON.stringify({ ...primary, url: "https://fixture.example.test/#unexpected" }),
			JSON.stringify({ api_key: primary.api_key }),
		]) {
			await writeFile(invalid, contents, { mode: 0o600 })
			const result = run(invalid)
			expect(result.status).toBe(1)
			expect(result.stdout).toBe("")
			expect(result.stderr).toContain("config.json path printed by checkfu deploy")
		}
		const missing = run(join(directory, "missing.json"))
		expect(missing.status).toBe(1)
		expect(missing.stdout).toBe("")
		expect(missing.stderr).toContain("config.json path printed by checkfu deploy")
	} finally {
		await rm(directory, { recursive: true, force: true })
	}
}, 45_000)
