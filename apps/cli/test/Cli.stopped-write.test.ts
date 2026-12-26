import { INTERRUPTED_EXIT_CODE } from "../src/Errors.ts"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtempSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "@effect/vitest"
import { cliProcessEnv } from "./helpers/ProcessEnv.ts"

const cliRoot = fileURLToPath(new URL("..", import.meta.url))

const SEND = [
	"sessions:events",
	"send",
	"--session-id",
	"sess_1",
	"--event",
	'{"type":"user.interrupt"}',
]

describe.skipIf(process.platform === "win32")("a command stopped with Ctrl-C", () => {
	it.each([
		{ name: "a write without an answer", args: SEND, starts: false, warned: true },
		{ name: "a write whose answer is not all there", args: SEND, starts: true, warned: true },
		{
			name: "a read",
			args: ["sessions", "retrieve", "--session-id", "sess_1"],
			starts: false,
			warned: false,
		},
	])(
		"says for $name whether it may have been done",
		async ({ args, starts, warned }) => {
			const config = mkdtempSync(join(tmpdir(), "checkfu-stopped-"))
			const server = createServer((_request, response) => {
				if (starts) {
					response.writeHead(200, { "content-type": "application/json" })
					response.write("{")
				}
			})
			server.listen(0, "127.0.0.1")
			await once(server, "listening")
			const address = server.address()
			const url = `http://127.0.0.1:${typeof address === "object" && address !== null ? address.port : 0}`
			const requested = once(server, "request")
			const child = spawn(
				"bun",
				[
					"--no-env-file",
					`--config=${join(cliRoot, "bunfig.toml")}`,
					join(cliRoot, "src", "main.ts"),
					"--base-url",
					url,
					...args,
				],
				{
					env: cliProcessEnv({ CHECKFU_API_KEY: "key", CHECKFU_CONFIG_DIR: config }),
					stdio: ["ignore", "ignore", "pipe"],
				},
			)
			let stderr = ""
			child.stderr.on("data", (chunk) => {
				stderr += String(chunk)
			})
			const closed = once(child, "close")
			try {
				await Promise.race([
					requested,
					closed.then(() => {
						throw new Error(`It sent nothing: ${stderr}`)
					}),
				])
				if (starts) {
					await sleep(500)
				}
				child.kill("SIGINT")
				expect((await closed)[0]).toBe(INTERRUPTED_EXIT_CODE)
				const said = `Stopped before the server answered (POST ${url}/v1/sessions/sess_1/events). It may have been done: look before you repeat it.\n`
				expect(stderr.endsWith(said)).toBe(warned)
				expect(stderr.includes("It may have been done")).toBe(warned)
			} finally {
				child.kill("SIGKILL")
				server.closeAllConnections()
				server.close()
				rmSync(config, { recursive: true, force: true })
			}
		},
		60_000,
	)
})
