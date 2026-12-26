import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"

const fixture = String.raw`import assert from "node:assert/strict"
import { createHmac } from "node:crypto"
import { createServer, request as httpRequest } from "node:http"
import { setTimeout as sleep } from "node:timers/promises"
import { createReceiver, normallyCompletedTurn, webhookHandler } from "./receiver.ts"

const keyBytes = Buffer.alloc(32, 97)
const secret = "whsec_" + keyBytes.toString("base64")
let now = 1_700_000_000_000
const envelope = (id: string, type: string) => Buffer.from(JSON.stringify({
	type: "event", id, created_at: new Date(now).toISOString(), data: { type, id: "référence" },
}))
const sign = (id: string, type: string, body = envelope(id, type)) => {
	const timestamp = String(Math.floor(now / 1000))
	const signature = createHmac("sha256", keyBytes).update(id + "." + timestamp + ".").update(body).digest("base64")
	return [body, { "webhook-id": id, "webhook-timestamp": timestamp, "webhook-signature": "v1," + signature }] as const
}

const completed = Promise.withResolvers<void>()
const started = Promise.withResolvers<void>()
let attempts = 0
const receive = createReceiver(secret, async (event) => {
	if (event.data.type !== "session.status_idled") return
	attempts += 1
	if (attempts === 1) {
		started.resolve()
		await completed.promise
	}
}, { now: () => now })

const a = receive(...sign("evt_1", "session.status_idled"))
const b = receive(...sign("evt_1", "session.status_idled"))
let acknowledged = false
void Promise.any([a, b]).then(() => { acknowledged = true })
await started.promise
await sleep(10)
assert.equal(attempts, 1)
assert.equal(acknowledged, false)
completed.reject(new Error("hidden raw body"))
assert.deepEqual(await Promise.all([a, b]), [503, 503])
assert.equal(await receive(...sign("evt_1", "session.status_idled")), 204)
assert.equal(await receive(...sign("evt_1", "session.status_idled")), 204)
assert.equal(await receive(...sign("evt_ignored", "future.event")), 204)
const [outputs, outputsHeaders] = sign("evt_outputs", "session.outputs_recorded")
assert.equal(await receive(outputs, { ...outputsHeaders, "webhook-signature": "" }), 401)
assert.equal(await receive(outputs, outputsHeaders), 204)
assert.equal(await receive(...sign("evt_malformed", "session.outputs_recorded", Buffer.from("{}"))), 400)
assert.equal(attempts, 2)

const [body, headers] = sign("evt_bad", "session.status_idled")
assert.equal(await receive(Buffer.concat([body, Buffer.from(" ")]), headers), 401)
assert.equal(attempts, 2)

const stop = { type: "session.status_idle", turn: 4, created_at: new Date(now).toISOString(), processed_at: new Date(now).toISOString() }
const history = [
	{ ...stop, id: "evt_18", seq: 18, stop_reason: { type: "requires_action", event_ids: ["evt_17"] } },
	{ ...stop, id: "evt_25", seq: 25, stop_reason: { type: "end_turn" } },
	{ ...stop, turn: 5, id: "evt_30", seq: 30, stop_reason: { type: "interrupted" } },
	{ ...stop, turn: 6, id: "evt_35", seq: 35, stop_reason: { type: "end_turn" }, interrupted: true },
]
assert.deepEqual(history.map(normallyCompletedTurn), [undefined, 4, undefined, undefined])

now += 14 * 24 * 60 * 60 * 1000 + 1_000
assert.equal(await receive(...sign("evt_1", "session.status_idled")), 204)
assert.equal(attempts, 3)

const timed = createReceiver(secret, async (_event, signal) => {
	await sleep(100, undefined, { signal })
}, { now: () => now, timeout: 10 })
assert.equal(await timed(...sign("evt_timeout", "session.status_idled")), 503)

const maxBytes = 64 * 1024
let processed = 0
const handleRequest = webhookHandler(createReceiver(secret, async (event) => {
	if (event.data.type === "future.event") return
	processed += 1
	if (processed === 2) throw new Error("temporary lookup failure")
}, { now: () => now }))
const server = createServer((request, response) => {
	void handleRequest(request, response)
})
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
try {
	const address = server.address()
	assert(address !== null && typeof address !== "string")
	const target = { host: "127.0.0.1", port: address.port, path: "/checkfu", method: "POST", agent: false }
	const send = (headers = {}, content: Buffer[] = [], { path = "/checkfu", method = "POST" } = {}) =>
		new Promise<number | undefined>((resolve, reject) => {
			const request = httpRequest({ ...target, path, method, headers }, (response) => {
				response.resume()
				response.once("end", () => resolve(response.statusCode))
			})
			request.once("error", reject)
			for (const chunk of content) request.write(chunk)
			request.end()
		})
	const padded = envelope("evt_exact", "session.status_idled")
	const exact = Buffer.concat([padded, Buffer.alloc(maxBytes - padded.length, 0x20)])
	const [, exactHeaders] = sign("evt_exact", "session.status_idled", exact)
	assert.equal(await send(exactHeaders, [exact.subarray(0, 50), exact.subarray(50)]), 204)
	assert.equal(await send(exactHeaders, [exact]), 204)
	const [retry, retryHeaders] = sign("evt_retry", "session.status_idled")
	assert.equal(await send(retryHeaders, [retry]), 503)
	assert.equal(await send(retryHeaders, [retry]), 204)
	const [ignored, ignoredHeaders] = sign("evt_ignored", "future.event")
	assert.equal(await send(ignoredHeaders, [ignored]), 204)
	const [forged, forgedHeaders] = sign("evt_forged", "session.status_idled")
	assert.equal(await send(forgedHeaders, [forged, Buffer.from(" ")]), 401)
	assert.equal(await send(exactHeaders, [exact], { path: "/other" }), 404)
	assert.equal(await send({}, [], { method: "GET" }), 405)
	assert.equal(await send({ "content-length": String(maxBytes + 1) }, []), 413)
	const tooLarge = Buffer.concat([exact, Buffer.from(" ")])
	const [, tooLargeHeaders] = sign("evt_too_large", "session.status_idled", tooLarge)
	assert.equal(await send(tooLargeHeaders, [exact, tooLarge.subarray(maxBytes)]), 413)
	assert.equal(processed, 3)
} finally {
	const closing = new Promise<void>((resolve) => server.close(() => resolve()))
	server.closeAllConnections()
	await closing
}
`

it("acknowledges signed deliveries only after the runnable SDK receiver owns the result", () => {
	const guide = readFileSync(
		new URL("../../apps/docs/guides/receive-webhooks.mdx", import.meta.url),
		"utf8",
	)
	const source = guide.split("```ts receiver.ts\n")[1]?.split("\n```")[0]
	expect(source).toBeTypeOf("string")
	const directory = mkdtempSync(join(tmpdir(), "checkfu-webhook-receiver-"))
	try {
		symlinkSync(
			join(import.meta.dirname, "node_modules"),
			join(directory, "node_modules"),
			"junction",
		)
		writeFileSync(join(directory, "receiver.ts"), source ?? "")
		writeFileSync(join(directory, "verify.ts"), fixture)
		const result = spawnSync("bun", [join(directory, "verify.ts")], {
			cwd: directory,
			encoding: "utf8",
			timeout: 10_000,
		})
		expect(result.error).toBeUndefined()
		expect(result.status, result.stderr).toBe(0)
		expect(result.stderr).toContain("Webhook handler failed: evt_1")
		expect(result.stderr).toContain("Webhook handler failed: evt_timeout")
		expect(result.stderr).toContain("Webhook handler failed: evt_retry")
		expect(result.stderr).not.toContain("hidden raw body")
	} finally {
		rmSync(directory, { recursive: true, force: true })
	}
})
