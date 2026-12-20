import { execFile } from "node:child_process"
import { once } from "node:events"
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { expect, it } from "vitest"

const runFile = promisify(execFile)

it("runs the documented quickstart.mts example using CHECKFU_BASE_URL and CHECKFU_API_KEY", async () => {
	const document = await readFile(
		new URL("../../apps/docs/quickstart.mdx", import.meta.url),
		"utf8",
	)
	const example = /^[ \t]*```ts quickstart\.mts\r?\n([\s\S]*?)\r?\n[ \t]*```/mu.exec(document)?.[1]
	expect(example).toBeTypeOf("string")
	const normalized = (example ?? "").replaceAll(/^ {4}/gmu, "")
	expect(normalized).toContain("new Checkfu()")
	expect(document).not.toContain("environments create --name default")

	const at = "2026-01-01T00:00:00.000Z"
	const authHeaders: Array<string | undefined> = []
	const requests: Array<string> = []
	const server = createServer((req, res) => {
		authHeaders.push(req.headers.authorization)
		requests.push(`${req.method} ${req.url}`)
		if (req.method === "POST" && req.url === "/v1/agents") {
			res.writeHead(201, { "content-type": "application/json" }).end(
				JSON.stringify({
					id: "agent_qs",
					type: "agent",
					version: 1,
					current_version_id: "agv_qs_1",
					name: "Assistant",
					harness: "pi",
					model: { id: "anthropic/claude-sonnet-5-5" },
					system: null,
					description: null,
					mcp_servers: [],
					tools: [],
					skills: [],
					subagents: null,
					metadata: {},
					created_at: at,
					updated_at: at,
					archived_at: null,
				}),
			)
			return
		}
		if (req.method === "POST" && req.url === "/v1/environments") {
			res.writeHead(201, { "content-type": "application/json" }).end(
				JSON.stringify({
					id: "env_qs",
					type: "environment",
					version: 1,
					name: "default",
					description: null,
					config: { type: "cloud", networking: { type: "unrestricted" } },
					metadata: {},
					created_at: at,
					updated_at: at,
					archived_at: null,
				}),
			)
			return
		}
		if (req.method === "POST" && req.url === "/v1/sessions") {
			res.writeHead(201, { "content-type": "application/json" }).end(
				JSON.stringify({
					id: "sess_qs",
					type: "session",
					status: "idle",
					title: null,
					turn: 0,
					agent: { id: "agent_qs", version: 1 },
					environment_id: "env_qs",
					vault_ids: [],
					resources: [],
					mcp_server_credentials: [],
					machine_credentials: [],
					usage: { input_tokens: 0, output_tokens: 0 },
					metadata: {},
					created_at: at,
					updated_at: at,
					archived_at: null,
				}),
			)
			return
		}
		if (req.method === "POST" && req.url === "/v1/sessions/sess_qs/events") {
			res.writeHead(200, { "content-type": "application/json" }).end(
				JSON.stringify({
					data: [{ id: "evt_1", type: "user.message", turn: 1, queued: false }],
				}),
			)
			return
		}
		if (req.method === "GET" && req.url === "/v1/sessions/sess_qs/events/stream") {
			const msg = {
				id: "evt_2",
				seq: 2,
				type: "agent.message",
				created_at: at,
				processed_at: at,
				content: [{ type: "text", text: "All systems operational." }],
			}
			const idle = {
				id: "evt_3",
				seq: 3,
				type: "session.status_idle",
				created_at: at,
				processed_at: at,
				turn: 1,
				stop_reason: { type: "end_turn" },
				stop_details: null,
				usage: { input_tokens: 10, output_tokens: 5 },
			}
			res.writeHead(200, { "content-type": "text/event-stream" })
			res.end(
				`id: 2\nevent: agent.message\ndata: ${JSON.stringify(msg)}\n\nid: 3\nevent: session.status_idle\ndata: ${JSON.stringify(idle)}\n\n`,
			)
			return
		}
		res.writeHead(404).end()
	})

	const directory = await mkdtemp(join(tmpdir(), "checkfu-quickstart-"))
	try {
		server.listen(0, "127.0.0.1")
		await once(server, "listening")
		const address = server.address()
		if (address === null || typeof address === "string") {
			throw new Error("Expected loopback listener.")
		}
		await symlink(
			join(import.meta.dirname, "node_modules"),
			join(directory, "node_modules"),
			"junction",
		)
		const script = join(directory, "quickstart.mts")
		await writeFile(script, normalized)
		const result = await runFile("bun", [script], {
			cwd: directory,
			encoding: "utf8",
			timeout: 15_000,
			env: {
				PATH: process.env["PATH"],
				CHECKFU_BASE_URL: `http://127.0.0.1:${address.port}`,
				CHECKFU_API_KEY: "ck_quickstart_fixture",
				CHECKFU_MODEL_ID: "anthropic/claude-sonnet-5-5",
			},
		})
		expect(result.stdout.trim()).toBe("All systems operational.")
		expect(authHeaders.every((h) => h === "Bearer ck_quickstart_fixture")).toBe(true)
		// Every workspace already has its default Environment, which a session without environment_id uses.
		expect(requests).not.toContain("POST /v1/environments")

		await expect(
			runFile("bun", [script], {
				cwd: directory,
				encoding: "utf8",
				timeout: 10_000,
				env: {
					PATH: process.env["PATH"],
					CHECKFU_BASE_URL: `http://127.0.0.1:${address.port}`,
					CHECKFU_MODEL_ID: "anthropic/claude-sonnet-5-5",
				},
			}),
		).rejects.toMatchObject({ stderr: expect.stringContaining("CHECKFU_API_KEY") })
	} finally {
		server.closeAllConnections()
		server.close()
		await rm(directory, { recursive: true, force: true })
	}
}, 30_000)
