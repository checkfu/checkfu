import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"

const read = (path: string) =>
	readFileSync(new URL(`../../apps/docs/${path}`, import.meta.url), "utf8")

const harness = String.raw`import assert from "node:assert/strict"

const at = "2026-01-01T00:00:00.000Z"
let seenKey: string | null = null
let seenBody: { url?: string; event_types?: string[] } | null = null
globalThis.fetch = async (input, init) => {
	const request = new Request(input, init)
	assert.equal(request.method, "POST")
	assert.equal(new URL(request.url).pathname, "/v1/webhooks")
	seenKey = request.headers.get("idempotency-key")
	seenBody = await request.json()
	return Response.json({
		id: "whe_fixture",
		type: "webhook",
		url: seenBody?.url,
		description: null,
		event_types: seenBody?.event_types,
		status: "enabled",
		disabled_reason: null,
		secret_revision: 1,
		signing_secret: "whsec_fixture_secret",
		metadata: {},
		created_at: at,
		updated_at: at,
	}, { status: 201 })
}
await import("./register.ts")
assert.equal(seenKey, "primary-webhook-v1")
assert.deepEqual(seenBody, {
	url: "https://hooks.example.com/checkfu",
	event_types: ["session.status_idled", "automation_run.failed"],
})
`

it("runs the documented SDK webhook registration example with an idempotency key", () => {
	const guide = read("concepts/webhooks.mdx")
	const source = guide.split("```ts TypeScript\n")[1]?.split("\n```")[0]
	expect(source).toBeTypeOf("string")
	const directory = mkdtempSync(join(tmpdir(), "checkfu-webhook-registration-"))
	try {
		symlinkSync(
			join(import.meta.dirname, "node_modules"),
			join(directory, "node_modules"),
			"junction",
		)
		writeFileSync(join(directory, "register.ts"), source ?? "")
		writeFileSync(join(directory, "verify.ts"), harness)
		const result = spawnSync("bun", [join(directory, "verify.ts")], {
			cwd: directory,
			encoding: "utf8",
			env: {
				...process.env,
				CHECKFU_API_KEY: "ck_test",
				CHECKFU_BASE_URL: "http://localhost:1337",
			},
		})
		expect(result.error).toBeUndefined()
		expect(result.status, result.stderr).toBe(0)
		expect(result.stdout.trim()).toBe("whe_fixture whsec_fixture_secret")
	} finally {
		rmSync(directory, { recursive: true, force: true })
	}
})

it("documents Dashboard webhook links, redirect recovery, and secret rotation controls", () => {
	const dashboard = read("dashboard.mdx")
	const guide = read("concepts/webhooks.mdx")
	for (const anchor of [
		"register-in-the-dashboard",
		"recover-from-a-redirect",
		"rotate-the-signing-secret",
	]) {
		expect(dashboard).toContain(`(/concepts/webhooks#${anchor})`)
	}
	expect(guide).toContain("### Register in the Dashboard")
	expect(guide).toContain("**Add webhook**")
	expect(guide).toContain("**Send test delivery**")
	expect(guide).toContain("### Recover from a redirect")
	expect(guide).toContain("disabled_redirect")
	expect(guide).toContain("## Rotate the signing secret")
	expect(guide).toContain("checkfu webhooks:deliveries redeliver")
	expect(guide).toContain("checkfu webhooks rotate-secret")
})
