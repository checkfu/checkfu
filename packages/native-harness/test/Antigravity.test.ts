import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { it } from "node:test"
import * as Schema from "effect/Schema"
import { runAntigravityStep } from "../src/Antigravity.ts"

const readChild = Schema.decodeUnknownSync(
	Schema.fromJsonString(Schema.Struct({ port: Schema.Int, pid: Schema.Int })),
)
const descendant = `
	const http = require('node:http');
	process.on('SIGTERM', () => {});
	const socket = http.createServer((_request, response) => response.end('still running'));
	socket.listen(0, '127.0.0.1', () => process.send(socket.address().port));
`

const stopFixture = async (file: string) => {
	try {
		const { pid } = readChild(await readFile(file, "utf8"))
		process.kill(pid, "SIGKILL")
	} catch (error) {
		if (
			!(
				error instanceof Error &&
				"code" in error &&
				(error.code === "ENOENT" || error.code === "ESRCH")
			)
		) {
			throw error
		}
	}
}

for (const stdout of ["ignore", "inherit"] as const) {
	await it(
		`stops a surviving Python SDK descendant with ${stdout} stdout`,
		{ timeout: 30_000 },
		async () => {
			const scratch = await mkdtemp(join(tmpdir(), "checkfu-antigravity-process-test-"))
			const executable = join(scratch, "python-fixture")
			const childInfo = join(scratch, "child.json")
			try {
				await writeFile(
					executable,
					`#!${process.execPath}\n` +
						`
			const { spawn } = require('node:child_process');
			const { writeFileSync } = require('node:fs');
			const child = spawn(process.execPath, ['-e', ${JSON.stringify(descendant)}], {
				stdio: ['ignore', '${stdout}', 'ignore', 'ipc']
			});
			child.on('message', (port) => {
				writeFileSync(${JSON.stringify(childInfo)}, JSON.stringify({ port, pid: child.pid }));
				process.stdout.write(JSON.stringify({ text: 'SDK reply' }), () => process.exit(0));
			});
			process.stdin.resume();
		`,
					{ mode: 0o700 },
				)
				const outcome = await runAntigravityStep(
					{
						python: executable,
						model: "fixture",
						modelUrl: new URL("http://127.0.0.1:1"),
						instructions: "",
						input: "Run the fixture.",
						history: [],
						tools: [],
						results: [],
					},
					AbortSignal.timeout(20_000),
				)
				assert.deepEqual(outcome, { type: "reply", text: "SDK reply" })
				const { port } = readChild(await readFile(childInfo, "utf8"))
				await assert.rejects(
					fetch(`http://127.0.0.1:${port}`, { signal: AbortSignal.timeout(2000) }),
					TypeError,
				)
			} finally {
				try {
					await stopFixture(childInfo)
				} finally {
					await rm(scratch, { recursive: true, force: true })
				}
			}
		},
	)
}
