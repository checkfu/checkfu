import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"

const fixture = String.raw`import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readdir, readFile, stat, writeFile } from "node:fs/promises"
import { follow } from "./follow.mts"

const first = "https://first.example.test"
const second = "https://second.example.test"
const session = "sess_same"
const otherSession = "sess_other"
const calls = []
const handled = []
const originalLog = console.log
console.log = (...args) => { handled.push(args.join(" ")) }
const client = (baseUrl, events) => ({
	baseURL: baseUrl,
	sessions: { events: { stream: async (id, options) => {
		calls.push({ baseUrl, id, after: options?.after })
		return (async function* () {
			for (const seq of events) {
				if (options?.after === undefined || seq > options.after) {
					yield { type: "agent.message", seq, content: [{ text: "event-" + seq }] }
				}
			}
		})()
	} } },
})
const checkpoint = (base_url, session_id) => {
	const digest = createHash("sha256").update(JSON.stringify({ base_url, session_id })).digest("hex")
	return ".checkfu-cursor-" + digest + ".json"
}
const path = checkpoint(first, session)
const readCheckpoint = async () => JSON.parse(await readFile(path, "utf8"))

try {
	await follow(client(first, [1, 2]), session)
	assert.deepEqual(await readCheckpoint(), { base_url: first, session_id: session, seq: 2 })
	if (process.platform !== "win32") assert.equal((await stat(path)).mode & 0o777, 0o600)
	await follow(client(first, [1, 2]), session)
	await follow(client(second, [1]), session)
	await follow(client(first, [1]), otherSession)
	assert.deepEqual(calls.map(({ after }) => after), [undefined, 2, undefined, undefined])
	assert.deepEqual(handled, ["event-1", "event-2", "event-1", "event-1"])
	assert.equal((await readdir(".")).some((name) => name.endsWith(".tmp")), false)

	const saved = await readFile(path, "utf8")
	const before = calls.length
	for (const contents of [
		"",
		"{",
		JSON.stringify({ base_url: first, session_id: session, seq: 1.5 }),
		JSON.stringify({ base_url: first, session_id: session, seq: -1 }),
		JSON.stringify({ base_url: first, session_id: session, seq: Number.MAX_SAFE_INTEGER + 1 }),
		JSON.stringify({ base_url: second, session_id: session, seq: 2 }),
		JSON.stringify({ base_url: first, session_id: otherSession, seq: 2 }),
	]) {
		await writeFile(path, contents)
		await assert.rejects(follow(client(first, [3]), session), /Invalid Session stream checkpoint/)
		assert.equal(await readFile(path, "utf8"), contents)
	}
	assert.equal(calls.length, before)

	await writeFile(path, saved)
	await follow(client(first, [1, 2, 3]), session)
	assert.deepEqual(calls.at(-1)?.after, 2)
	assert.deepEqual(handled.at(-1), "event-3")
	assert.equal((await readCheckpoint()).seq, 3)
	assert.equal((await readdir(".")).some((name) => name.endsWith(".tmp")), false)
} finally {
	console.log = originalLog
}
`

it("resumes the published example from completed checkpoints scoped to a deployment and Session", () => {
	const guide = readFileSync(
		new URL("../../apps/docs/guides/resume-a-stream.mdx", import.meta.url),
		"utf8",
	)
	const source = guide.split("```ts follow.mts\n")[1]?.split("\n```")[0]
	expect(source).toBeTypeOf("string")
	const directory = mkdtempSync(join(tmpdir(), "checkfu-stream-checkpoint-"))
	try {
		symlinkSync(
			join(import.meta.dirname, "node_modules"),
			join(directory, "node_modules"),
			"junction",
		)
		writeFileSync(join(directory, "follow.mts"), source ?? "")
		writeFileSync(join(directory, "fixture.mts"), fixture)
		const result = spawnSync("bun", [join(directory, "fixture.mts")], {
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
