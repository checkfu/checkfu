import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "@effect/vitest"
import * as Schema from "effect/Schema"

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url))
const script = join(repoRoot, "apps", "cli", "scripts", "alchemy-query.ts")
const ACCOUNT = "0123456789abcdef0123456789abcdef"

interface ProcessEnv {
	[name: string]: string
}

const Answer = Schema.fromJsonString(
	Schema.Struct({
		status: Schema.String,
		account_id: Schema.optional(Schema.String),
		message: Schema.optional(Schema.String),
		image: Schema.optional(Schema.String),
		nativeImage: Schema.optional(Schema.String),
	}),
)

const ask = (
	home: string,
	extra: ProcessEnv,
	question: ReadonlyArray<string>,
	runtimeOptions: ReadonlyArray<string> = [],
): typeof Answer.Type => {
	const env: ProcessEnv = {}
	for (const [key, value] of Object.entries(process.env)) {
		if (value !== undefined && !/^(CLOUDFLARE_|ALCHEMY_|CI$)/.test(key)) {
			env[key] = value
		}
	}
	const result = spawnSync("bun", [...runtimeOptions, script, ...question], {
		cwd: home,
		env: { ...env, ALCHEMY_HOME: home, ...extra },
		encoding: "utf8",
		timeout: 60_000,
	})
	const line = result.stdout.split("\n").findLast((candidate) => candidate.startsWith("@checkfu "))
	expect(line, result.stderr).toBeDefined()
	return Schema.decodeSync(Answer)((line ?? "").slice("@checkfu ".length))
}

const askAccount = (home: string, extra: ProcessEnv) => ask(home, extra, ["account", "default", ""])

describe("alchemy-query against the installed Alchemy", () => {
	it("reports the account Alchemy would act on, or why it cannot", () => {
		const home = mkdtempSync(join(tmpdir(), "checkfu-alchemy-home-"))
		try {
			expect(askAccount(home, {})).toMatchObject({ status: "not-configured" })
			expect(
				askAccount(home, { CLOUDFLARE_ACCOUNT_ID: ACCOUNT, CLOUDFLARE_API_TOKEN: "token" }),
			).toEqual({ status: "connected", account_id: ACCOUNT })
			expect(
				askAccount(home, {
					CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
					CLOUDFLARE_API_KEY: "key",
					CLOUDFLARE_EMAIL: "ops@example.com",
				}),
			).toEqual({ status: "connected", account_id: ACCOUNT })
			expect(askAccount(home, { CI: "true" })).toMatchObject({ status: "error" })
		} finally {
			rmSync(home, { recursive: true, force: true })
		}
	}, 240_000)

	it("uses the installed Cloudflare SDK's registry credential for both pinned image checks", () => {
		const home = mkdtempSync(join(tmpdir(), "checkfu-alchemy-registry-"))
		try {
			const manifest = (kind: string) => {
				const blob = "fixture-" + kind
				const content = JSON.stringify({
					mediaType: "application/vnd.oci.image.manifest.v1+json",
					config: {
						digest: "sha256:" + createHash("sha256").update(blob).digest("hex"),
						size: Buffer.byteLength(blob),
					},
					layers: [],
				})
				return { content, digest: "sha256:" + createHash("sha256").update(content).digest("hex") }
			}
			const workspace = manifest("workspace")
			const native = manifest("native")
			const manifests = { workspace, native }
			const fixtures = join(home, "registry.json")
			const trace = join(home, "registry-trace.txt")
			writeFileSync(fixtures, JSON.stringify({ account: ACCOUNT, manifests, trace }))
			const report = ask(
				home,
				{
					CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
					CLOUDFLARE_API_TOKEN: "fixture-cloudflare-token",
					CHECKFU_TEST_REGISTRY: fixtures,
				},
				["image", "default", "", workspace.digest, native.digest],
				["--preload", join(import.meta.dirname, "helpers", "RegistryQueryFixture.ts")],
			)
			const registry = "registry.cloudflare.com/" + ACCOUNT + "/checkfu-sandbox@"
			expect(report).toEqual({
				status: "found",
				image: registry + workspace.digest,
				nativeImage: registry + native.digest,
			})
			expect(readFileSync(trace, "utf8").trim().split("\n")).toEqual([
				"issued",
				"workspace",
				"native",
			])
		} finally {
			rmSync(home, { recursive: true, force: true })
		}
	}, 60_000)
})
