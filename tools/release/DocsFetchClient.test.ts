import { execFile } from "node:child_process"
import { once } from "node:events"
import { readFile, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { expect, it } from "vitest"

const tsx = fileURLToPath(import.meta.resolve("tsx/cli"))
const execute = promisify(execFile)

it(
	"runs the SDK reference's minimal fetch client example against a deployment",
	{ timeout: 25_000 },
	async () => {
		const guide = await readFile(
			new URL("../../apps/docs/reference/typescript-sdk.mdx", import.meta.url),
			"utf8",
		)
		const source = guide.split("```ts fetch-client.ts\n")[1]?.split("\n```")[0]
		if (source === undefined) {
			throw new Error("Expected the SDK reference's fetch-client.ts example.")
		}
		const seen: Array<string> = []
		const server = createServer((request, response) => {
			seen.push(`${request.method} ${request.url} ${request.headers.authorization}`)
			response.writeHead(200, { "content-type": "application/json" })
			response.end(JSON.stringify({ id: "agent_123", type: "agent", name: "Fixture agent" }))
		}).listen(0, "127.0.0.1")
		await once(server, "listening")
		const address = server.address()
		if (address === null || typeof address === "string") {
			throw new Error("Expected the fixture deployment to listen on a port.")
		}
		const baseUrl = `http://127.0.0.1:${address.port}`
		const file = new URL("./.docs-fetch-client.mts", import.meta.url)
		try {
			await writeFile(file, source)
			const { stdout } = await execute(process.execPath, [tsx, fileURLToPath(file)], {
				env: { ...process.env, CHECKFU_BASE_URL: baseUrl, CHECKFU_API_KEY: "ck_fixture" },
				encoding: "utf8",
				timeout: 15_000,
			})
			expect(stdout.trim()).toBe(`Fixture agent ${baseUrl}/v1/agents/agent_123`)
			expect(seen).toEqual(["GET /v1/agents/agent_123 Bearer ck_fixture"])
		} finally {
			server.close()
			await rm(file, { force: true })
		}
	},
)

it("runs the nested resource examples on disposable data", { timeout: 25_000 }, async () => {
	const guide = await readFile(
		new URL("../../apps/docs/reference/typescript-sdk.mdx", import.meta.url),
		"utf8",
	)
	const source = guide.split("```ts nested-resources.ts\n")[1]?.split("\n```")[0]
	expect(source).toBeDefined()
	const file = new URL("./.docs-nested-resources.mts", import.meta.url)
	try {
		await writeFile(
			file,
			`
import Checkfu from "@checkfu/sdk"
const storeId = "store_1", memoryId = "memory_2", credentialId = "credential_3", vaultId = "vault_4"
await using client = new Checkfu({
	baseURL: "https://fixture.invalid",
	apiKey: "ck_fixture",
	fetch: async (input, init) => {
		const request = new Request(input, init)
		console.log(request.method, new URL(request.url).pathname)
		return Response.json(request.url.endsWith("/versions") ? { data: [], next_page: null } : {})
	},
})
${source}
`,
		)
		const { stdout } = await execute(process.execPath, [tsx, fileURLToPath(file)], {
			timeout: 15_000,
		})
		const memory = "/v1/memory_stores/store_1/memories/memory_2"
		expect(stdout.trim().split("\n")).toEqual([
			"GET /v1/vaults/vault_4/credentials/credential_3",
			`GET ${memory}`,
			`GET ${memory}/versions`,
			`DELETE ${memory}`,
		])
	} finally {
		await rm(file, { force: true })
	}
})
