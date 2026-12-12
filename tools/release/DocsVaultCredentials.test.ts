import { spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { Schema } from "effect"
import { expect, it } from "vitest"

const decodeRequest = Schema.decodeUnknownSync(
	Schema.fromJsonString(
		Schema.Struct({
			method: Schema.String,
			path: Schema.String,
			displayName: Schema.optionalKey(Schema.String),
			auth: Schema.optionalKey(Schema.JsonObject),
			tokenMatches: Schema.optionalKey(Schema.Boolean),
		}),
	),
)

const transport = String.raw`
import * as ConsumerRedacted from "effect/Redacted"
import { secret } from "@checkfu/sdk"

let separateStores = false
try {
	ConsumerRedacted.value(secret("probe"))
} catch (error) {
	separateStores = error instanceof Error && error.message === "Unable to get redacted value"
}
if (!separateStores) throw new Error("The consumer and SDK must use separate Effect instances.")

const dates = {
	created_at: "2026-12-01T00:00:00.000Z",
	updated_at: "2026-12-01T00:00:00.000Z",
	archived_at: null,
}
const vault = {
	...dates,
	id: "vlt_docs_example",
	type: "vault",
	display_name: "Support tools",
	end_user: null,
	metadata: {},
	custody: { storing: 0, held: 0, erasing: 0 },
}
const auth = { type: "static_secret", scope: { match: "exact", targets: ["https://mcp.example.com/mcp"] }, send: { type: "header", name: "Authorization", value: "Bearer {token}" } }
const credentials = "/v1/vaults/" + vault.id + "/credentials"
globalThis.fetch = async (input, init) => {
	const request = new Request(input, init)
	const path = new URL(request.url).pathname
	const body = await request.json()
	if (request.method === "POST" && path === "/v1/vaults") {
		console.log(JSON.stringify({ method: request.method, path, displayName: body.display_name }))
		return Response.json(vault, { status: 201 })
	}
	if (request.method === "POST" && path === credentials) {
		const { token, ...rules } = body.auth
		console.log(JSON.stringify({
			method: request.method,
			path,
			auth: rules,
			tokenMatches: token === process.env.DOCS_MCP_TOKEN,
		}))
		return Response.json({
			...dates,
			id: "cred_docs_example",
			type: "vault_credential",
			vault_id: vault.id,
			display_name: null,
			metadata: {},
			auth,
			custody: "held",
		}, { status: 201 })
	}
	throw new Error("Unexpected request from the Vault example.")
}
`

it(
	"creates a Vault credential with a consumer's separate Effect installation",
	{ timeout: 25_000 },
	() => {
		const guide = readFileSync(
			new URL("../../apps/docs/concepts/vaults.mdx", import.meta.url),
			"utf8",
		)
		const example = guide.split("```ts TypeScript\n")[1]?.split("\n```")[0]
		if (example === undefined) {
			throw new Error("Missing TypeScript credential example in the Vault guide.")
		}

		const directory = mkdtempSync(join(tmpdir(), "checkfu-docs-vault-"))
		try {
			const dependencies = join(directory, "node_modules")
			const sdk = dirname(fileURLToPath(import.meta.resolve("@checkfu/sdk/package.json")))
			const effect = dirname(fileURLToPath(import.meta.resolve("effect/package.json")))
			mkdirSync(join(dependencies, "@checkfu"), { recursive: true })
			symlinkSync(sdk, join(dependencies, "@checkfu", "sdk"), "junction")
			const consumerEffect = join(dependencies, "effect")
			mkdirSync(consumerEffect)
			cpSync(join(effect, "package.json"), join(consumerEffect, "package.json"))
			cpSync(join(effect, "dist"), join(consumerEffect, "dist"), { recursive: true })

			const transportPath = join(directory, "fetch.mjs")
			const examplePath = join(directory, "vault.ts")
			writeFileSync(transportPath, transport)
			const run = (source: string) => {
				const token = randomUUID()
				writeFileSync(examplePath, source)
				const result = spawnSync(
					"bun",
					["--no-env-file", "--preload", transportPath, examplePath],
					{
						cwd: directory,
						env: {
							...process.env,
							CHECKFU_API_KEY: "ck_docs_vault_fixture",
							CHECKFU_BASE_URL: "https://vault-guide.example.test",
							CHECKFU_CONNECTION_FILE: join(directory, "unused-connection.json"),
							DOCS_MCP_TOKEN: token,
						},
						encoding: "utf8",
						timeout: 10_000,
					},
				)
				expect(result.error).toBeUndefined()
				expect(result.stdout.includes(token) || result.stderr.includes(token)).toBe(false)
				return {
					status: result.status,
					foreignRefused: result.stderr.includes(
						'Expected a string or secret(value) from @checkfu/sdk\n  at ["auth"]["token"]',
					),
					requests: result.stdout
						.trim()
						.split("\n")
						.filter(Boolean)
						.map((line) => decodeRequest(line)),
				}
			}
			const vaultRequest = { method: "POST", path: "/v1/vaults", displayName: "Support tools" }
			const foreignWrapper = example.replace("token: secret(", "token: ConsumerRedacted.make(")
			expect(run('import * as ConsumerRedacted from "effect/Redacted"\n' + foreignWrapper)).toEqual(
				{
					status: 1,
					foreignRefused: true,
					requests: [vaultRequest],
				},
			)
			const sent = {
				status: 0,
				foreignRefused: false,
				requests: [
					vaultRequest,
					{
						method: "POST",
						path: "/v1/vaults/vlt_docs_example/credentials",
						auth: {
							type: "static_secret",
							scope: { match: "exact", targets: ["https://mcp.example.com/mcp"] },
							send: { type: "header", name: "Authorization", value: "Bearer {token}" },
						},
						tokenMatches: true,
					},
				],
			}
			expect(run(example)).toEqual(sent)
			const plain = example.replace(
				"token: secret(process.env.DOCS_MCP_TOKEN!)",
				"token: process.env.DOCS_MCP_TOKEN!",
			)
			expect(plain).not.toBe(example)
			expect(run(plain)).toEqual(sent)
		} finally {
			rmSync(directory, { recursive: true, force: true })
		}
	},
)
