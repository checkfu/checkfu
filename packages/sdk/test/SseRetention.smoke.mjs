import { equal, ok } from "node:assert/strict"
import { setImmediate } from "node:timers/promises"
import { Checkfu } from "../src/Checkfu.ts"

const observe = async (idleTimeoutMs) => {
	const refs = []
	const gates = [1024, 3072].map((count) => ({
		count,
		reached: Promise.withResolvers(),
		resume: Promise.withResolvers(),
	}))
	const encoder = new TextEncoder()
	let cancelled = 0
	const body = new ReadableStream(
		{
			async pull(controller) {
				const gate = gates.find(({ count }) => count === refs.length)
				if (gate) {
					gate.reached.resolve()
					await gate.resume.promise
					if (cancelled > 0) {
						return
					}
				}
				const bytes = encoder.encode(": keepalive\n\n")
				refs.push(new WeakRef(bytes))
				controller.enqueue(bytes)
			},
			cancel() {
				cancelled++
			},
		},
		{ highWaterMark: 0 },
	)
	const client = new Checkfu({
		apiKey: "ck_test_key",
		baseURL: "https://api.example.test",
		maxRetries: 0,
		fetch: async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
	})
	const reader = idleTimeoutMs === undefined ? body.getReader() : undefined
	const consume = async () => {
		if (reader) {
			try {
				for (;;) {
					if ((await reader.read()).done) {
						break
					}
				}
			} finally {
				reader.releaseLock()
			}
		} else {
			for await (const event of client.sessions.events.stream("sess_1", undefined, {
				idleTimeoutMs,
				maxReconnectAttempts: 0,
			})) {
				throw new Error("Unexpected event " + event.type)
			}
		}
	}
	const reading = consume()
	const counts = []
	try {
		for (const gate of gates) {
			await Promise.race([gate.reached.promise, reading])
			equal(refs.length, gate.count)
			for (let turn = 0; turn < 3; turn++) {
				await setImmediate()
				globalThis.gc()
			}
			counts.push(refs.slice(0, 1024).filter((ref) => ref.deref() !== undefined).length)
			if (gate.count === 1024) {
				gate.resume.resolve()
			}
		}
	} finally {
		if (reader) {
			await reader.cancel()
		}
		await client.close()
		for (const gate of gates) {
			gate.resume.resolve()
		}
		try {
			await reading
		} catch (error) {
			equal(error._tag, "APIUserAbortError")
		}
		equal(body.locked, false)
		equal(cancelled, 1)
	}
	return counts
}

const control = await observe(undefined)
ok(
	control.every((count) => count < 32),
	"Plain reader control inconclusive: " + control.join(", "),
)
const enabled = await observe(60_000)
const disabled = await observe(0)

for (const counts of [enabled, disabled]) {
	ok(
		counts.every((count, index) => count <= control[index] + 32),
		"Consumed SSE chunks retained: " + JSON.stringify({ control, enabled, disabled }),
	)
}
