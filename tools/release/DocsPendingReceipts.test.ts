import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"

const fixture = String.raw`import assert from "node:assert/strict"
import Checkfu from "@checkfu/sdk"
import { restoreEnvironmentArchive } from "./restore-environment-archive.ts"

const at = "2026-01-01T00:00:00.000Z"
let reads = 0
const client = new Checkfu({
	apiKey: "ck_test_key",
	baseUrl: "http://localhost:1337",
	fetch: async (input, init) => {
		const request = new Request(input, init)
		assert.equal(request.method, "GET")
		assert.equal(new URL(request.url).pathname, "/v1/environments/env_1")
		reads += 1
		return Response.json({
			id: "env_1",
			type: "environment",
			version: 1,
			name: "Workspace",
			description: null,
			config: { type: "cloud", networking: { type: "unrestricted" } },
			metadata: {},
			created_at: at,
			updated_at: at,
			archived_at: reads === 1 ? null : at,
		})
	},
})

const saved = JSON.stringify({ id: "env_1", type: "environment", pending: true })
try {
	await assert.rejects(client.waitForPending(JSON.parse(saved)), /requires an explicit "until" predicate/)
	assert.equal(reads, 0)
	const confirmed = await restoreEnvironmentArchive(client, saved)
	assert.equal(confirmed.archived_at, at)
	assert.equal(reads, 2)
} finally {
	await client.close()
}
`

it("waits for the archive state in the published restored-receipt example", () => {
	const guide = readFileSync(
		new URL("../../apps/docs/reference/typescript-sdk.mdx", import.meta.url),
		"utf8",
	)
	const example = guide.split("```ts restore-environment-archive.ts\n")[1]?.split("\n```")[0]
	expect(example).toBeTypeOf("string")
	const directory = mkdtempSync(join(tmpdir(), "checkfu-docs-pending-"))
	try {
		symlinkSync(
			join(import.meta.dirname, "node_modules"),
			join(directory, "node_modules"),
			"junction",
		)
		writeFileSync(join(directory, "restore-environment-archive.ts"), example ?? "")
		writeFileSync(join(directory, "verify.ts"), fixture)
		const result = spawnSync("bun", [join(directory, "verify.ts")], {
			cwd: directory,
			encoding: "utf8",
			timeout: 10_000,
		})
		expect(result.error).toBeUndefined()
		expect(result.status, result.stderr).toBe(0)
	} finally {
		rmSync(directory, { recursive: true, force: true })
	}
}, 15_000)
