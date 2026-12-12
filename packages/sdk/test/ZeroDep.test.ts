import { describe, expect, it } from "vitest"
import {
	CheckfuFetchError,
	CheckfuLite,
	createCheckfuClient,
	defineTool,
	isLocalToolJsonObject,
	verifyWebhookSignatureLite,
} from "../src/ZeroDep.ts"
import type { SseFrame } from "../src/ZeroDep.ts"

describe("@checkfu/sdk/lite zero-dependency client", () => {
	it("retries transient 503 responses on idempotent calls, streams SSE, and runs local tools", async () => {
		let agentAttempts = 0
		const timeline: Array<{
			readonly id: string
			readonly seq: number
			readonly type: string
			readonly name?: string
			readonly input?: { readonly x: number }
			readonly content?: ReadonlyArray<{ readonly type: string; readonly text: string }>
			readonly stop_reason?: { readonly type: string }
		}> = []
		let seq = 0
		let turn = 0

		const client = createCheckfuClient({
			apiKey: "ck_zero_dep_test",
			baseURL: "https://api.example.test/v1",
			retryBaseDelayMs: 0,
			maxRetries: 2,
			fetch: async (input, init) => {
				const url = new URL(
					typeof input === "string" ? input : "href" in input ? input.href : input.url,
				)
				const headers = new Headers(init?.headers)
				expect(headers.get("authorization")).toBe("Bearer ck_zero_dep_test")

				if (url.pathname === "/v1/agents/agent_1") {
					agentAttempts += 1
					if (agentAttempts === 1) {
						return new Response("retry me", { status: 503 })
					}
					return Response.json({
						id: "agent_1",
						type: "agent",
						name: "Lite Agent",
						version: 1,
					})
				}

				if (url.pathname === "/v1/sessions/sess_1/events/stream") {
					return new Response('id: 1\nevent: ping\ndata: {"ok":true}\n\n', {
						status: 200,
						headers: { "content-type": "text/event-stream" },
					})
				}

				if (url.pathname === "/v1/sessions/sess_1/events" && init?.method === "POST") {
					const body = JSON.parse(String(init.body)) as {
						readonly events: ReadonlyArray<{
							readonly type: string
							readonly content?: ReadonlyArray<{ readonly text: string }>
						}>
					}
					const first = body.events[0]
					if (first?.type === "user.message") {
						turn += 1
						timeline.push(
							{
								id: `call_double_${turn}`,
								seq: (seq += 1),
								type: "agent.custom_tool_use",
								name: "double",
								input: { x: turn === 1 ? 21 : 100 },
							},
							{
								id: `idle_pause_${turn}`,
								seq: (seq += 1),
								type: "session.status_idle",
								stop_reason: { type: "requires_action" },
							},
						)
					} else if (first?.type === "user.custom_tool_result") {
						timeline.push(
							{
								id: `msg_${turn}`,
								seq: (seq += 1),
								type: "agent.message",
								content: [{ type: "text", text: `Doubled=${first.content?.[0]?.text ?? ""}` }],
							},
							{
								id: `idle_done_${turn}`,
								seq: (seq += 1),
								type: "session.status_idle",
								stop_reason: { type: "end_turn" },
							},
						)
					}
					return Response.json({ data: [] })
				}

				if (url.pathname === "/v1/sessions/sess_1/events" && (init?.method ?? "GET") === "GET") {
					const after = Number(url.searchParams.get("page") ?? "0")
					return Response.json({ data: timeline.filter((e) => e.seq > after) })
				}

				return new Response("not found", { status: 404 })
			},
		})

		expect(client).toBeInstanceOf(CheckfuLite)
		expect(client.baseURL).toBe("https://api.example.test")

		const agent = await client.request("agents.retrieve", { path: { agent_id: "agent_1" } })
		expect(agentAttempts).toBe(2)
		expect(agent.id).toBe("agent_1")

		const frames = []
		for await (const frame of client.streamSse("/v1/sessions/sess_1/events/stream")) {
			frames.push(frame)
		}
		expect(frames).toEqual([{ id: "1", event: "ping", data: '{"ok":true}' }])

		const doubleTool = defineTool<{ readonly x: number }, number>({
			name: "double",
			description: "Doubles a number",
			inputSchema: { type: "object", properties: { x: { type: "number" } }, required: ["x"] },
			parse: (raw) => {
				if (!isLocalToolJsonObject(raw) || typeof raw["x"] !== "number") {
					throw new Error("Expected numeric x")
				}
				return { x: raw["x"] }
			},
			execute: ({ x }: { readonly x: number }) => x * 2,
		})

		const run = await client.runWithLocalTools({
			sessionId: "sess_1",
			prompt: "Double 21",
			tools: [doubleTool],
			pollIntervalMs: 0,
		})
		expect(run.text).toBe("Doubled=42")
		expect(run.stopReason).toBe("end_turn")

		// Verify a second turn on the same session does not re-execute turn 1's tool call.
		let turn2Invocations = 0
		const trackedDouble = defineTool<{ readonly x: number }, number>({
			name: "double",
			description: "Doubles a number",
			inputSchema: { type: "object", properties: { x: { type: "number" } }, required: ["x"] },
			parse: (raw) => {
				if (!isLocalToolJsonObject(raw) || typeof raw["x"] !== "number") {
					throw new Error("Expected numeric x")
				}
				return { x: raw["x"] }
			},
			execute: ({ x }: { readonly x: number }) => {
				turn2Invocations += 1
				return x * 2
			},
		})
		const run2 = await client.runWithLocalTools({
			sessionId: "sess_1",
			prompt: "Double 100",
			tools: [trackedDouble],
			pollIntervalMs: 0,
		})
		expect(turn2Invocations).toBe(1)
		expect(run2.text).toBe("Doubled=200")
		expect(run2.stopReason).toBe("end_turn")
	})

	it("verifies HMAC-SHA256 webhook signatures with Web Crypto and zero external dependencies", async () => {
		const secret = "whsec_zero_dep_secret"
		const timestamp = "1700000000"
		const body = JSON.stringify({ id: "evt_1", type: "session.status_idle" })
		const key = await crypto.subtle.importKey(
			"raw",
			new TextEncoder().encode(secret),
			{ name: "HMAC", hash: "SHA-256" },
			false,
			["sign"],
		)
		const sigBytes = new Uint8Array(
			await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${timestamp}.${body}`)),
		)
		const hex = Array.from(sigBytes, (b) => b.toString(16).padStart(2, "0")).join("")

		expect(
			await verifyWebhookSignatureLite({
				body,
				signatureHeader: `v1=${hex}`,
				timestampHeader: timestamp,
				secret,
				nowSeconds: 1_700_000_050,
			}),
		).toBe(true)

		expect(
			await verifyWebhookSignatureLite({
				body,
				signatureHeader: `v1=${hex}`,
				timestampHeader: timestamp,
				secret,
				nowSeconds: 1_700_000_500,
			}),
		).toBe(false)
	})

	it("supports 5-line client.run() and session handle helpers (run, fork, createToken)", async () => {
		const client = createCheckfuClient({
			apiKey: "ck_quickstart",
			baseURL: "https://api.example.test",
			retryBaseDelayMs: 0,
			fetch: async (input, init) => {
				const url = new URL(
					typeof input === "string" ? input : "href" in input ? input.href : input.url,
				)
				if (url.pathname === "/v1/sessions" && init?.method === "POST") {
					const body = JSON.parse(String(init.body)) as {
						readonly agent: string
						readonly environment_id?: string
					}
					expect(body.agent).toBe("agent_quick")
					expect(body.environment_id).toBeUndefined()
					return Response.json(
						{ id: "sess_quick", type: "session", status: "idle" },
						{ status: 201 },
					)
				}
				if (url.pathname === "/v1/sessions/sess_quick/runs" && init?.method === "POST") {
					return Response.json(
						{
							type: "session_run",
							session_id: "sess_quick",
							status: "idle",
							output_text: "done!",
							stop_reason: "end_turn",
							event_id: "evt_1",
						},
						{ status: 201 },
					)
				}
				if (url.pathname === "/v1/sessions/sess_quick/fork" && init?.method === "POST") {
					return Response.json(
						{ id: "sess_forked", type: "session", status: "idle" },
						{ status: 201 },
					)
				}
				if (url.pathname === "/v1/sessions/sess_quick/token" && init?.method === "POST") {
					return Response.json(
						{
							type: "session_token",
							token: "ses_tok_abc",
							session_id: "sess_quick",
							scopes: ["events:read", "events:write", "actions:respond"],
							expires_at: "2026-12-12T00:00:00.000Z",
						},
						{ status: 201 },
					)
				}
				return new Response("not found", { status: 404 })
			},
		})

		const { sessionId, result } = await client.run({ agent: "agent_quick", prompt: "hello" })
		expect(sessionId).toBe("sess_quick")
		expect("output_text" in result && result.output_text).toBe("done!")

		const session = client.session(sessionId)
		const forked = await session.fork({ atSeq: 2, title: "Branch" })
		expect(forked.id).toBe("sess_forked")
		const token = await session.createToken({ ttlSeconds: 300 })
		expect(token.token).toBe("ses_tok_abc")
	})

	it("cancels the underlying SSE ReadableStream when consumer breaks early", async () => {
		const encoder = new TextEncoder()
		let cancelCount = 0
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encoder.encode('id: 1\nevent: tick\ndata: {"n":1}\n\n'))
				controller.enqueue(encoder.encode('id: 2\nevent: tick\ndata: {"n":2}\n\n'))
			},
			cancel() {
				cancelCount += 1
			},
		})
		const client = createCheckfuClient({
			apiKey: "ck_sse_cancel",
			baseURL: "https://api.example.test",
			fetch: async () =>
				new Response(body, {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				}),
		})

		const seen = []
		for await (const frame of client.streamSse("/v1/sessions/sess_1/events/stream")) {
			seen.push(frame)
			break
		}

		expect(seen).toEqual([{ id: "1", event: "tick", data: '{"n":1}' }])
		expect(cancelCount).toBe(1)

		let throwCancelCount = 0
		const throwBody = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encoder.encode('id: 1\nevent: tick\ndata: {"n":1}\n\n'))
			},
			cancel() {
				throwCancelCount += 1
			},
		})
		const throwClient = createCheckfuClient({
			apiKey: "ck_sse_throw_cancel",
			baseURL: "https://api.example.test",
			fetch: async () =>
				new Response(throwBody, {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				}),
		})
		await expect(
			(async () => {
				for await (const _frame of throwClient.streamSse("/v1/sessions/sess_1/events/stream")) {
					throw new Error("consumer failure")
				}
			})(),
		).rejects.toThrow("consumer failure")
		expect(throwCancelCount).toBe(1)
	})

	it("parses CRLF SSE frames across chunk boundaries and flushes trailing EOF frames", async () => {
		const encoder = new TextEncoder()
		const chunks = [
			encoder.encode('id: 1\r\nevent: first\r\ndata: {"n":1}\r\n\r'),
			encoder.encode(""),
			encoder.encode("\nid: 2\r\nevent: multi\r\ndata: line1\r"),
			encoder.encode('\ndata: line2\r\n\r\nid: 3\r\nevent: final\r\ndata: {"eof":true}'),
		]
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				for (const chunk of chunks) {
					controller.enqueue(chunk)
				}
				controller.close()
			},
		})
		const client = createCheckfuClient({
			apiKey: "ck_sse_crlf",
			baseURL: "https://api.example.test",
			fetch: async () =>
				new Response(body, {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				}),
		})

		const frames = []
		for await (const frame of client.streamSse("/v1/sessions/sess_1/events/stream")) {
			frames.push(frame)
		}

		expect(frames).toEqual([
			{ id: "1", event: "first", data: '{"n":1}' },
			{ id: "2", event: "multi", data: "line1\nline2" },
			{ id: "3", event: "final", data: '{"eof":true}' },
		])
	})

	it("clears the request open timeout after SSE headers arrive while honoring caller abort signal mid-stream", async () => {
		const encoder = new TextEncoder()
		// 1. Long-lived idle SSE stream outlives timeoutMs once headers arrive.
		const slowStream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encoder.encode('id: 1\ndata: {"part":1}\n\n'))
				setTimeout(() => {
					controller.enqueue(encoder.encode('id: 2\ndata: {"part":2}\n\n'))
					controller.close()
				}, 150)
			},
		})
		const slowClient = createCheckfuClient({
			apiKey: "ck_sse_idle",
			baseURL: "https://api.example.test",
			timeoutMs: 100,
			maxRetries: 0,
			fetch: async () =>
				new Response(slowStream, {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				}),
		})
		const idleFrames = []
		for await (const frame of slowClient.streamSse("/v1/sessions/sess_1/events/stream")) {
			idleFrames.push(frame)
		}
		expect(idleFrames).toEqual([
			{ id: "1", event: null, data: '{"part":1}' },
			{ id: "2", event: null, data: '{"part":2}' },
		])

		// 2. Caller AbortSignal aborts an open SSE stream mid-read and propagates abort to fetch signal.
		let capturedSignal: AbortSignal | null | undefined
		let cancelled = false
		const hangingStream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encoder.encode('id: 1\ndata: {"hello":true}\n\n'))
			},
			cancel() {
				cancelled = true
			},
		})
		const abortClient = createCheckfuClient({
			apiKey: "ck_sse_abort",
			baseURL: "https://api.example.test",
			timeoutMs: 5000,
			maxRetries: 0,
			fetch: async (_input, init) => {
				capturedSignal = init?.signal
				return new Response(hangingStream, {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				})
			},
		})
		const callerAbort = new AbortController()
		const abortReason = new Error("caller aborted SSE")
		const received: Array<SseFrame> = []
		const consume = async () => {
			for await (const frame of abortClient.streamSse("/v1/sessions/sess_1/events/stream", {
				signal: callerAbort.signal,
			})) {
				received.push(frame)
				setTimeout(() => {
					callerAbort.abort(abortReason)
				}, 20)
			}
		}
		const raceResult = await Promise.race([
			consume().then(
				() => "completed",
				(error: unknown) => error,
			),
			new Promise<string>((resolve) => {
				setTimeout(() => {
					resolve("timed_out_waiting_for_abort")
				}, 400)
			}),
		])

		expect(received).toEqual([{ id: "1", event: null, data: '{"hello":true}' }])
		expect(raceResult).toBe(abortReason)
		expect(capturedSignal?.aborted).toBe(true)
		expect(cancelled).toBe(true)

		// 3. Open timeout still aborts when SSE response headers never arrive.
		const openTimeoutClient = createCheckfuClient({
			apiKey: "ck_sse_open_timeout",
			baseURL: "https://api.example.test",
			timeoutMs: 100,
			maxRetries: 0,
			fetch: (_input, init) =>
				new Promise<Response>((_resolve, reject) => {
					init?.signal?.addEventListener(
						"abort",
						() => {
							reject(
								init.signal?.reason instanceof Error ? init.signal.reason : new Error("aborted"),
							)
						},
						{ once: true },
					)
				}),
		})
		await expect(
			(async () => {
				for await (const _frame of openTimeoutClient.streamSse(
					"/v1/sessions/sess_1/events/stream",
				)) {
					// never reached
				}
			})(),
		).rejects.toThrow("Request timed out")
	})

	it('passes redirect: "manual" on fetch requests to prevent leaking bearer tokens across redirects', async () => {
		const redirects: Array<RequestRedirect | undefined> = []
		const client = createCheckfuClient({
			apiKey: "ck_redirect_guard",
			baseURL: "https://api.example.test",
			retryBaseDelayMs: 0,
			fetch: async (input, init) => {
				redirects.push(init?.redirect)
				const url = new URL(
					typeof input === "string" ? input : "href" in input ? input.href : input.url,
				)
				if (url.pathname === "/v1/agents/agent_1") {
					return Response.json({ id: "agent_1", type: "agent", name: "Guard", version: 1 })
				}
				return new Response("data: ok\n\n", {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				})
			},
		})

		await client.request("agents.retrieve", { path: { agent_id: "agent_1" } })
		for await (const _frame of client.streamSse("/v1/sessions/sess_1/events/stream")) {
			// consume
		}

		expect(redirects).toEqual(["manual", "manual"])
	})

	it("does not retry 409 Conflict responses", async () => {
		let attempts = 0
		const client = createCheckfuClient({
			apiKey: "ck_no_409_retry",
			baseURL: "https://api.example.test",
			maxRetries: 2,
			retryBaseDelayMs: 0,
			fetch: async () => {
				attempts += 1
				return Response.json(
					{ error: { type: "conflict_error", message: "Already exists" } },
					{ status: 409 },
				)
			},
		})

		await expect(
			client.request("agents.retrieve", { path: { agent_id: "agent_1" } }),
		).rejects.toSatisfy(
			(error: unknown) => error instanceof CheckfuFetchError && error.status === 409,
		)
		expect(attempts).toBe(1)
	})

	it("cancels retried 503 response bodies before issuing the retry request", async () => {
		const encoder = new TextEncoder()
		let attempts = 0
		let firstBodyCancelled = false
		let cancelledBeforeSecondAttempt = false
		const client = createCheckfuClient({
			apiKey: "ck_retry_cancel",
			baseURL: "https://api.example.test",
			maxRetries: 2,
			retryBaseDelayMs: 0,
			fetch: async () => {
				attempts += 1
				if (attempts === 1) {
					const retryBody = new ReadableStream<Uint8Array>({
						start(controller) {
							controller.enqueue(encoder.encode("service unavailable"))
						},
						cancel() {
							firstBodyCancelled = true
						},
					})
					return new Response(retryBody, { status: 503 })
				}
				cancelledBeforeSecondAttempt = firstBodyCancelled
				return Response.json({ id: "agent_1", type: "agent", name: "Recovered", version: 1 })
			},
		})

		const agent = await client.request("agents.retrieve", { path: { agent_id: "agent_1" } })
		expect(agent.id).toBe("agent_1")
		expect(attempts).toBe(2)
		expect(firstBodyCancelled).toBe(true)
		expect(cancelledBeforeSecondAttempt).toBe(true)
	})
})
