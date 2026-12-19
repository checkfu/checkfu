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
