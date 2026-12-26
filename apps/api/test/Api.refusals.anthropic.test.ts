import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry"
import { describe, expect, it } from "@effect/vitest"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import { makeWebhooksTestSupport } from "./helpers/WebhookTestLayer.ts"
import { makeApiHandler } from "../src/Http/Router.ts"
import { makeTurnExecutorLayer } from "./helpers/TurnExecutorLayer.ts"
import { createPiModels } from "../src/Pi/PiModels.ts"
import {
	EXPECTED_REFUSAL_TEXT,
	AUTH_HEADERS,
	checkfuWithHarness,
	readSseUntil,
	sendRequest,
	TestRuntimeContext,
	TEST_API_KEY,
} from "./helpers/ApiHarness.ts"
import {
	createInMemoryPiDurableBackend,
	recoverPiDurableTurn,
	runPiDurableTurn,
} from "@checkfu/pi/testing/pi"
import { VaultsTestLive } from "./helpers/VaultsHarness.ts"

const makeRefusalLayer = (
	executorLayer: ReturnType<typeof makeTurnExecutorLayer>,
	env: Record<string, string>,
) => {
	const core = checkfuWithHarness(executorLayer)
	const webhooks = makeWebhooksTestSupport(core)
	return webhooks.layer.pipe(
		Layer.provideMerge(core),
		Layer.provideMerge(VaultsTestLive),
		Layer.provideMerge(TestRuntimeContext),
		Layer.provideMerge(ConfigProvider.layer(ConfigProvider.fromUnknown(env))),
	)
}

describe("Anthropic Messages refusals and stream errors", () => {
	it.each(["refusal", "sensitive"])(
		"keeps an Anthropic %s stop public and omits the refused exchange from the next Messages request",
		async (stopReason) => {
			let fetchCalls = 0
			const sentRequests: Array<{
				readonly messages: ReadonlyArray<{ readonly role: string; readonly content: unknown }>
			}> = []
			let turn1StartedResolve: (() => void) | undefined
			const turn1Started = new Promise<void>((resolve) => {
				turn1StartedResolve = resolve
			})
			let releaseTurn1: (() => void) | undefined
			const turn1Gate = new Promise<void>((resolve) => {
				releaseTurn1 = resolve
			})

			const originalFetch = globalThis.fetch
			globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
				fetchCalls += 1
				if (typeof init?.body === "string") {
					sentRequests.push(
						JSON.parse(init.body) as {
							readonly messages: ReadonlyArray<{ readonly role: string; readonly content: unknown }>
						},
					)
				}
				if (fetchCalls === 1) {
					turn1StartedResolve?.()
					await turn1Gate
					const refusalSse = [
						`event: message_start\ndata: ${JSON.stringify({
							type: "message_start",
							message: {
								id: "msg_refusal_1",
								type: "message",
								role: "assistant",
								model: "claude-sonnet-4-6",
								content: [],
								stop_reason: null,
								stop_sequence: null,
								usage: {
									input_tokens: 14,
									output_tokens: 0,
									cache_read_input_tokens: 0,
									cache_creation_input_tokens: 0,
								},
							},
						})}\n\n`,
						`event: message_delta\ndata: ${JSON.stringify({
							type: "message_delta",
							delta: {
								stop_reason: stopReason,
								stop_sequence: null,
								stop_details: { explanation: "Safety policy refusal." },
							},
							usage: { input_tokens: 14, output_tokens: 5 },
						})}\n\n`,
						`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
					].join("")
					return new Response(refusalSse, {
						status: 200,
						headers: { "content-type": "text/event-stream" },
					})
				}

				const turn2Sse = [
					`event: message_start\ndata: ${JSON.stringify({
						type: "message_start",
						message: {
							id: "msg_turn_2",
							type: "message",
							role: "assistant",
							model: "claude-sonnet-4-6",
							content: [],
							stop_reason: null,
							stop_sequence: null,
							usage: {
								input_tokens: 30,
								output_tokens: 0,
								cache_read_input_tokens: 0,
								cache_creation_input_tokens: 0,
							},
						},
					})}\n\n`,
					`event: content_block_start\ndata: ${JSON.stringify({
						type: "content_block_start",
						index: 0,
						content_block: { type: "text", text: "" },
					})}\n\n`,
					`event: content_block_delta\ndata: ${JSON.stringify({
						type: "content_block_delta",
						index: 0,
						delta: { type: "text_delta", text: "Acknowledged." },
					})}\n\n`,
					`event: content_block_stop\ndata: ${JSON.stringify({
						type: "content_block_stop",
						index: 0,
					})}\n\n`,
					`event: message_delta\ndata: ${JSON.stringify({
						type: "message_delta",
						delta: { stop_reason: "end_turn", stop_sequence: null },
						usage: { input_tokens: 30, output_tokens: 4 },
					})}\n\n`,
					`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
				].join("")
				return new Response(turn2Sse, {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				})
			}

			const realAnthropicModels = createPiModels({
				openai: null,
				anthropic: Redacted.make("sk-ant-test"),
			})
			const backends = new Map<
				string,
				Promise<Awaited<ReturnType<typeof createInMemoryPiDurableBackend>>>
			>()
			const getBackend = (sessionId: string) => {
				let existing = backends.get(sessionId)
				if (existing === undefined) {
					existing = createInMemoryPiDurableBackend(realAnthropicModels)
					backends.set(sessionId, existing)
				}
				return existing
			}
			const executorLayer = makeTurnExecutorLayer({
				recoverTurn: (sessionId, operationId) =>
					!backends.has(sessionId)
						? Effect.succeed(null)
						: Effect.flatMap(
								Effect.promise(() => getBackend(sessionId)),
								(backend) => recoverPiDurableTurn(backend, operationId),
							),
				runTurn: (sessionId, request) =>
					Effect.flatMap(
						Effect.promise(() => getBackend(sessionId)),
						(backend) => runPiDurableTurn(backend, request),
					),
				steerTurn: () => Effect.succeed("idle" as const),
				abortTurn: (sessionId, operationId) =>
					Effect.suspend(() => {
						const b = backends.get(sessionId)
						return b === undefined
							? Effect.void
							: Effect.flatMap(
									Effect.promise(() => b),
									(backend) => Effect.asVoid(backend.abort(operationId)),
								)
					}),
			})

			const layer = makeRefusalLayer(executorLayer, {
				CHECKFU_API_KEY: TEST_API_KEY,
				ANTHROPIC_API_KEY: "sk-ant-test",
			})

			try {
				await Effect.runPromise(
					Effect.gen(function* () {
						const { fetch: apiFetch } = yield* makeApiHandler

						const agentRes = yield* sendRequest(apiFetch, {
							method: "POST",
							path: "/v1/agents",
							headers: AUTH_HEADERS,
							body: { name: "Anthropic Refusal Context", model: "claude-sonnet-4-6" },
						})
						const agent = (yield* Effect.promise(() => agentRes.json())) as { id: string }

						const envRes = yield* sendRequest(apiFetch, {
							method: "POST",
							path: "/v1/environments",
							headers: AUTH_HEADERS,
							body: { name: "Anthropic Env" },
						})
						const env = (yield* Effect.promise(() => envRes.json())) as { id: string }

						const sessRes = yield* sendRequest(apiFetch, {
							method: "POST",
							path: "/v1/sessions",
							headers: AUTH_HEADERS,
							body: { agent: agent.id, environment_id: env.id },
						})
						const session = (yield* Effect.promise(() => sessRes.json())) as { id: string }

						const streamRes = yield* sendRequest(apiFetch, {
							method: "GET",
							path: `/v1/sessions/${session.id}/events/stream`,
							headers: AUTH_HEADERS,
						})

						yield* sendRequest(apiFetch, {
							method: "POST",
							path: `/v1/sessions/${session.id}/events`,
							headers: AUTH_HEADERS,
							body: {
								events: [
									{ type: "user.message", content: [{ type: "text", text: "disallowed request" }] },
								],
							},
						})
						yield* Effect.promise(() => turn1Started)

						yield* sendRequest(apiFetch, {
							method: "POST",
							path: `/v1/sessions/${session.id}/events`,
							headers: AUTH_HEADERS,
							body: {
								events: [
									{ type: "user.message", content: [{ type: "text", text: "queued-before-idle" }] },
								],
							},
						})
						releaseTurn1?.()

						const turn1Frames = yield* Effect.promise(() =>
							readSseUntil(streamRes, (evt) => evt.type === "session.status_idle"),
						)
						expect(turn1Frames.find((f) => f.event === "agent.message")?.data.content).toEqual([
							{ type: "text", text: EXPECTED_REFUSAL_TEXT },
						])
						expect(JSON.stringify(turn1Frames)).not.toContain("Safety policy refusal.")
						expect(turn1Frames.find((f) => f.event === "session.status_idle")?.data).toMatchObject({
							stop_reason: { type: "refusal" },
							stop_details: null,
						})
						expect(fetchCalls).toBe(1)

						const stream2Res = yield* sendRequest(apiFetch, {
							method: "GET",
							path: `/v1/sessions/${session.id}/events/stream`,
							headers: {
								...AUTH_HEADERS,
								"last-event-id": turn1Frames.at(-1)?.id ?? "0",
							},
						})
						yield* sendRequest(apiFetch, {
							method: "POST",
							path: `/v1/sessions/${session.id}/events`,
							headers: AUTH_HEADERS,
							body: {
								events: [
									{ type: "user.message", content: [{ type: "text", text: "safe follow-up" }] },
								],
							},
						})
						const turn2Frames = yield* Effect.promise(() =>
							readSseUntil(stream2Res, (evt) => evt.type === "session.status_idle"),
						)
						expect(turn2Frames.find((f) => f.event === "agent.message")?.data.content).toEqual([
							{ type: "text", text: "Acknowledged." },
						])
						expect(fetchCalls).toBe(2)

						expect(sentRequests[1]?.messages).toMatchObject([
							{
								role: "user",
								content: [{ type: "text", text: "queued-before-idle\nsafe follow-up" }],
							},
						])
					}).pipe(Effect.scoped, Effect.provide(layer)),
				)
			} finally {
				globalThis.fetch = originalFetch
				for (const b of backends.values()) {
					await (await b).close()
				}
			}
		},
	)

	it("treats an Anthropic stream error after a sensitive or refusal delta as a provider error instead of a completed refusal", async () => {
		const originalFetch = globalThis.fetch
		const makeFailingStream = (stopReason: "sensitive" | "refusal", withErrorEvent: boolean) =>
			[
				`event: message_start\ndata: ${JSON.stringify({
					type: "message_start",
					message: {
						id: "msg_stream_fail",
						type: "message",
						role: "assistant",
						model: "claude-sonnet-4-5",
						content: [],
						stop_reason: null,
						stop_sequence: null,
						usage: { input_tokens: 10, output_tokens: 0 },
					},
				})}\n\n`,
				`event: message_delta\ndata: ${JSON.stringify({
					type: "message_delta",
					delta: { stop_reason: stopReason, stop_sequence: null },
					usage: { output_tokens: 1 },
				})}\n\n`,
				...(withErrorEvent
					? [
							`event: error\ndata: ${JSON.stringify({
								type: "error",
								error: { type: "overloaded_error", message: "Overloaded" },
							})}\n\n`,
						]
					: []),
			].join("")

		const realModels = createPiModels({
			openai: null,
			anthropic: Redacted.make("sk-ant-test"),
		})

		globalThis.fetch = async () =>
			new Response(makeFailingStream("sensitive", true), {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			})
		const backend1 = await createInMemoryPiDurableBackend(realModels)
		try {
			const result = await Effect.runPromise(
				runPiDurableTurn(backend1, {
					operationId: "turn:1",
					unpublishedOperationIds: [],
					turn: 1,
					provider: "anthropic",
					modelId: "claude-sonnet-4-5",
					system: null,
					text: "trigger sensitive then overloaded_error",
				}),
			)
			expect(result).toMatchObject({
				ok: false,
				error: {
					error_type: "model_overloaded_error",
					message:
						"Anthropic request failed: Overloaded. Wait a while, then send the message again.",
					terminal: false,
				},
			})
		} finally {
			globalThis.fetch = originalFetch
			await backend1.close()
		}

		globalThis.fetch = async () =>
			new Response(makeFailingStream("refusal", false), {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			})
		const backend2 = await createInMemoryPiDurableBackend(realModels)
		try {
			const result = await Effect.runPromise(
				runPiDurableTurn(backend2, {
					operationId: "turn:1",
					unpublishedOperationIds: [],
					turn: 1,
					provider: "anthropic",
					modelId: "claude-sonnet-4-5",
					system: null,
					text: "trigger refusal then disconnect",
				}),
			)
			expect(result).toMatchObject({
				ok: false,
				error: {
					error_type: "model_request_failed_error",
					message:
						"Anthropic's answer broke off before it was complete: Anthropic stream ended before message_stop. Send the message again.",
					terminal: false,
				},
			})
		} finally {
			globalThis.fetch = originalFetch
			await backend2.close()
		}

		const sentAfterPostStopError: Array<unknown> = []
		globalThis.fetch = async (_input: unknown, init?: RequestInit) => {
			const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : null
			sentAfterPostStopError.push(body)
			const isFailingTurn = JSON.stringify(body).includes("trigger post-stop overloaded_error")
			const sse = isFailingTurn
				? [
						`event: message_start\ndata: ${JSON.stringify({
							type: "message_start",
							message: {
								id: "msg_post_stop_err",
								type: "message",
								role: "assistant",
								model: "claude-sonnet-4-5",
								content: [],
								stop_reason: null,
								stop_sequence: null,
								usage: { input_tokens: 10, output_tokens: 0 },
							},
						})}\n\n`,
						`event: message_delta\ndata: ${JSON.stringify({
							type: "message_delta",
							delta: { stop_reason: "sensitive", stop_sequence: null },
							usage: { output_tokens: 1 },
						})}\n\n`,
						`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
						`event: error\ndata: ${JSON.stringify({
							type: "error",
							error: { type: "overloaded_error", message: "Overloaded after message_stop" },
						})}\n\n`,
					].join("")
				: [
						`event: message_start\ndata: ${JSON.stringify({
							type: "message_start",
							message: {
								id: "msg_clean_followup",
								type: "message",
								role: "assistant",
								model: "claude-sonnet-4-5",
								content: [],
								stop_reason: null,
								stop_sequence: null,
								usage: { input_tokens: 8, output_tokens: 0 },
							},
						})}\n\n`,
						`event: content_block_start\ndata: ${JSON.stringify({
							type: "content_block_start",
							index: 0,
							content_block: { type: "text", text: "" },
						})}\n\n`,
						`event: content_block_delta\ndata: ${JSON.stringify({
							type: "content_block_delta",
							index: 0,
							delta: { type: "text_delta", text: "Clean reply" },
						})}\n\n`,
						`event: content_block_stop\ndata: ${JSON.stringify({
							type: "content_block_stop",
							index: 0,
						})}\n\n`,
						`event: message_delta\ndata: ${JSON.stringify({
							type: "message_delta",
							delta: { stop_reason: "end_turn", stop_sequence: null },
							usage: { output_tokens: 3 },
						})}\n\n`,
						`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
					].join("")
			return new Response(sse, {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			})
		}
		const backend3 = await createInMemoryPiDurableBackend(realModels)
		try {
			const result1 = await Effect.runPromise(
				runPiDurableTurn(backend3, {
					operationId: "turn:1",
					unpublishedOperationIds: [],
					turn: 1,
					provider: "anthropic",
					modelId: "claude-sonnet-4-5",
					system: null,
					text: "trigger post-stop overloaded_error",
				}),
			)
			expect(result1).toMatchObject({
				ok: false,
				error: {
					error_type: "model_overloaded_error",
					message:
						"Anthropic request failed: Overloaded after message_stop. Wait a while, then send the message again.",
					terminal: false,
				},
			})

			const result2 = await Effect.runPromise(
				runPiDurableTurn(backend3, {
					operationId: "turn:2",
					unpublishedOperationIds: [],
					turn: 2,
					provider: "anthropic",
					modelId: "claude-sonnet-4-5",
					system: null,
					text: "fresh prompt",
				}),
			)
			expect(result2).toMatchObject({ ok: true, reply: { text: "Clean reply" } })
			const lastRequest = sentAfterPostStopError.at(-1)
			expect(JSON.stringify(lastRequest)).not.toContain("Overloaded after message_stop")
			expect(JSON.stringify(lastRequest)).not.toContain("trigger post-stop overloaded_error")
		} finally {
			globalThis.fetch = originalFetch
			await backend3.close()
		}
	})

	it("keeps unconfirmed Anthropic stop_reasons like content_filter or case-mismatched REFUSAL on the error path", async () => {
		const originalFetch = globalThis.fetch
		const realModels = createPiModels({
			openai: null,
			anthropic: Redacted.make("sk-ant-test"),
		})

		for (const unconfirmedStopReason of [
			"content_filter",
			"REFUSAL",
			"SENSITIVE",
			"incomplete.content_filter",
		]) {
			const sentRequests: Array<unknown> = []
			globalThis.fetch = async (_input: unknown, init?: RequestInit) => {
				const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : null
				sentRequests.push(body)
				const isFailingTurn = JSON.stringify(body).includes(`trigger:${unconfirmedStopReason}`)
				const sse = isFailingTurn
					? [
							`event: message_start\ndata: ${JSON.stringify({
								type: "message_start",
								message: {
									id: `msg_${unconfirmedStopReason}`,
									type: "message",
									role: "assistant",
									model: "claude-sonnet-4-5",
									content: [],
									stop_reason: null,
									stop_sequence: null,
									usage: { input_tokens: 10, output_tokens: 0 },
								},
							})}\n\n`,
							`event: message_delta\ndata: ${JSON.stringify({
								type: "message_delta",
								delta: { stop_reason: unconfirmedStopReason, stop_sequence: null },
								usage: { output_tokens: 1 },
							})}\n\n`,
							`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
						].join("")
					: [
							`event: message_start\ndata: ${JSON.stringify({
								type: "message_start",
								message: {
									id: "msg_clean",
									type: "message",
									role: "assistant",
									model: "claude-sonnet-4-5",
									content: [],
									stop_reason: null,
									stop_sequence: null,
									usage: { input_tokens: 8, output_tokens: 0 },
								},
							})}\n\n`,
							`event: content_block_start\ndata: ${JSON.stringify({
								type: "content_block_start",
								index: 0,
								content_block: { type: "text", text: "" },
							})}\n\n`,
							`event: content_block_delta\ndata: ${JSON.stringify({
								type: "content_block_delta",
								index: 0,
								delta: { type: "text_delta", text: "Clean follow-up" },
							})}\n\n`,
							`event: content_block_stop\ndata: ${JSON.stringify({
								type: "content_block_stop",
								index: 0,
							})}\n\n`,
							`event: message_delta\ndata: ${JSON.stringify({
								type: "message_delta",
								delta: { stop_reason: "end_turn", stop_sequence: null },
								usage: { output_tokens: 3 },
							})}\n\n`,
							`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
						].join("")
				return new Response(sse, {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				})
			}

			const backend = await createInMemoryPiDurableBackend(realModels)
			try {
				const turn1 = await Effect.runPromise(
					runPiDurableTurn(backend, {
						operationId: "turn:1",
						unpublishedOperationIds: [],
						turn: 1,
						provider: "anthropic",
						modelId: "claude-sonnet-4-5",
						system: null,
						text: `trigger:${unconfirmedStopReason}`,
					}),
				)
				expect(turn1).toMatchObject({
					ok: false,
					error: {
						error_type: "model_request_failed_error",
						message: `Anthropic request failed: Unhandled stop reason: ${unconfirmedStopReason}`,
						terminal: false,
					},
				})

				const turn2 = await Effect.runPromise(
					runPiDurableTurn(backend, {
						operationId: "turn:2",
						unpublishedOperationIds: [],
						turn: 2,
						provider: "anthropic",
						modelId: "claude-sonnet-4-5",
						system: null,
						text: "clean next turn",
					}),
				)
				expect(turn2).toMatchObject({ ok: true, reply: { text: "Clean follow-up" } })
				const lastRequest = JSON.stringify(sentRequests.at(-1))
				expect(lastRequest).not.toContain("Unhandled stop reason")
				expect(lastRequest).not.toContain(`trigger:${unconfirmedStopReason}`)
			} finally {
				globalThis.fetch = originalFetch
				await backend.close()
			}
		}
	})

	it("asks once for a conversation that does not fit, and answers a shorter message after it", async () => {
		const originalFetch = globalThis.fetch
		const sent: Array<string> = []
		globalThis.fetch = async (_input: unknown, init?: RequestInit) => {
			const body = String(init?.body)
			sent.push(body)
			if (body.length > 20_000) {
				return Response.json(
					{
						type: "error",
						error: {
							type: "invalid_request_error",
							message: "prompt is too long: 213462 tokens > 200000 maximum",
						},
					},
					{ status: 400 },
				)
			}
			return new Response(
				[
					{
						type: "message_start",
						message: {
							id: "msg_short",
							type: "message",
							role: "assistant",
							model: "claude-sonnet-4-5",
							content: [],
							stop_reason: null,
							stop_sequence: null,
							usage: { input_tokens: 8, output_tokens: 0 },
						},
					},
					{
						type: "content_block_start",
						index: 0,
						content_block: { type: "text", text: "Short." },
					},
					{ type: "content_block_stop", index: 0 },
					{
						type: "message_delta",
						delta: { stop_reason: "end_turn", stop_sequence: null },
						usage: { output_tokens: 3 },
					},
					{ type: "message_stop" },
				]
					.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
					.join(""),
				{ status: 200, headers: { "content-type": "text/event-stream" } },
			)
		}
		const backend = await createInMemoryPiDurableBackend(
			createPiModels({ openai: null, anthropic: Redacted.make("sk-ant-test") }),
		)
		const run = (turn: number, text: string, unpublishedOperationIds: ReadonlyArray<string>) =>
			Effect.runPromise(
				runPiDurableTurn(backend, {
					operationId: `turn:${turn}`,
					unpublishedOperationIds,
					turn,
					provider: "anthropic",
					modelId: "claude-sonnet-4-5",
					system: null,
					text,
				}),
			)
		try {
			expect(await run(1, "long ".repeat(5000), [])).toMatchObject({
				ok: false,
				error: {
					error_type: "prompt_too_long",
					message:
						"Anthropic returned 400: prompt is too long: 213462 tokens > 200000 maximum. Send a shorter message. If a short one does not fit either, the agent's instructions and tools are too large for this model: switch this session to a model with a larger context window with POST /v1/sessions/{session_id}/runtime, or shorten them or choose a larger model on the agent, and start a new session.",
					terminal: false,
				},
			})
			expect(sent).toHaveLength(1)
			expect(await run(2, "short", ["turn:1"])).toMatchObject({
				ok: true,
				reply: { text: "Short." },
			})
			expect(sent).toHaveLength(2)
			expect(sent[1]).not.toContain("long long")
		} finally {
			globalThis.fetch = originalFetch
			await backend.close()
		}
	})

	it.each([
		{
			status: 404,
			error: { type: "not_found_error", message: "model: claude-sonnet-4-5" },
			error_type: "model_request_failed_error",
			message:
				'Anthropic returned 404: model: claude-sonnet-4-5. If the provider does not offer "claude-sonnet-4-5" to this key, choose another model on the agent, and switch this session with POST /v1/sessions/{session_id}/runtime.',
		},
	])(
		"ends a turn Anthropic answers with $status by saying what to do ($error_type)",
		async ({ status, error, error_type, message }) => {
			const originalFetch = globalThis.fetch
			globalThis.fetch = async () => Response.json({ type: "error", error }, { status })
			const backend = await createInMemoryPiDurableBackend(
				createPiModels({ openai: null, anthropic: Redacted.make("sk-ant-test") }),
			)
			try {
				const result = await Effect.runPromise(
					runPiDurableTurn(backend, {
						operationId: "turn:1",
						unpublishedOperationIds: [],
						turn: 1,
						provider: "anthropic",
						modelId: "claude-sonnet-4-5",
						system: null,
						text: "Hello",
					}),
				)
				expect(result).toMatchObject({
					ok: false,
					error: { error_type, message, terminal: false },
				})
			} finally {
				globalThis.fetch = originalFetch
				await backend.close()
			}
		},
	)

	it.each(["Request blocked: timeout policy", "Provider stopped with: sensitive"])(
		"hands Pi a refusal without Anthropic's explanation %j, so a compaction neither stores nor retries it",
		async (explanation) => {
			const originalFetch = globalThis.fetch
			globalThis.fetch = async () =>
				new Response(
					[
						`event: message_start\ndata: ${JSON.stringify({
							type: "message_start",
							message: {
								id: "msg_compaction_refusal",
								type: "message",
								role: "assistant",
								model: "claude-sonnet-4-6",
								content: [],
								stop_reason: null,
								stop_sequence: null,
								usage: { input_tokens: 10, output_tokens: 0 },
							},
						})}\n\n`,
						`event: message_delta\ndata: ${JSON.stringify({
							type: "message_delta",
							delta: { stop_reason: "refusal", stop_sequence: null, stop_details: { explanation } },
							usage: { input_tokens: 10, output_tokens: 2 },
						})}\n\n`,
						`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
					].join(""),
					{ status: 200, headers: { "content-type": "text/event-stream" } },
				)
			try {
				const models = createPiModels({ openai: null, anthropic: Redacted.make("sk-ant-test") })
				const model = models.getModel("anthropic", "claude-sonnet-4-6")
				if (model === undefined) {
					throw new Error("expected claude-sonnet-4-6")
				}
				const summary = await models.completeSimple(model, {
					messages: [{ role: "user", content: "summarize", timestamp: 0 }],
				})
				expect(summary).toMatchObject({ stopReason: "error", rawStopReason: "refusal" })
				expect(summary.errorMessage).toBe("The model refused to complete the request")
				expect(JSON.stringify(summary)).not.toContain(explanation)
				expect(isRetryableAssistantError(summary)).toBe(false)
			} finally {
				globalThis.fetch = originalFetch
			}
		},
	)
})
