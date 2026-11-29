import { afterEach, describe, expect, it, vi } from "vitest"
import { forwardNativeModelRequest } from "../src/Harness/NativeModelEgress.ts"
import { NATIVE_OPENAI, translateCliResult } from "../src/Harness/NativeCli.ts"

afterEach(() => {
	vi.unstubAllGlobals()
})

describe("native harness model egress", () => {
	it("authenticates only the exact pinned provider request while the turn holds a grant", async () => {
		const upstream = vi.fn(async () => new Response("model reply"))
		vi.stubGlobal("fetch", upstream)
		const origin = "https://api.openai.test"
		const grant = { harness: "codex", model: "gpt-5.4", turn: 1 } as const
		const request = (model: string, path = "/v1/responses") =>
			new Request(`https://${NATIVE_OPENAI}${path}`, {
				method: "POST",
				headers: { authorization: "Bearer guest-value", "x-external-secret": "guest-data" },
				body: JSON.stringify({ model, input: "Hello" }),
			})

		expect(
			(await forwardNativeModelRequest(request("gpt-5.4"), undefined, "real-key", origin)).status,
		).toBe(403)
		expect(
			(await forwardNativeModelRequest(request("gpt-5.1"), grant, "real-key", origin)).status,
		).toBe(403)
		expect(
			(await forwardNativeModelRequest(request("gpt-5.4", "/v1/files"), grant, "real-key", origin))
				.status,
		).toBe(403)
		expect(upstream).not.toHaveBeenCalled()

		expect(
			await (await forwardNativeModelRequest(request("gpt-5.4"), grant, "real-key", origin)).text(),
		).toBe("model reply")
		expect(upstream).toHaveBeenCalledExactlyOnceWith(new URL("/v1/responses", origin), {
			method: "POST",
			headers: new Headers({
				authorization: "Bearer real-key",
				"content-type": "application/json",
			}),
			body: JSON.stringify({ model: "gpt-5.4", input: "Hello" }),
			redirect: "manual",
			signal: expect.any(AbortSignal),
		})
	})

	it("refuses a redirect from the model endpoint", async () => {
		const upstream = vi.fn(
			async () =>
				new Response(null, { status: 302, headers: { location: "https://elsewhere.test" } }),
		)
		vi.stubGlobal("fetch", upstream)
		const result = await forwardNativeModelRequest(
			new Request(`https://${NATIVE_OPENAI}/v1/responses`, {
				method: "POST",
				body: JSON.stringify({ model: "gpt-5.4" }),
			}),
			{ harness: "codex", model: "gpt-5.4", turn: 1 },
			"real-key",
			"https://api.openai.test",
		)
		expect(result.status).toBe(502)
		expect(result.headers.has("location")).toBe(false)
		expect(upstream).toHaveBeenCalledTimes(1)
	})

	it("requires native completion and keeps the native resume identity", () => {
		const sessionId = "3ae15498-91b3-4942-b29d-1e4c22240aaa"
		const prefix = [
			{ type: "thread.started", thread_id: sessionId },
			{ type: "item.completed", item: { type: "agent_message", text: "Ready." } },
		]
		const stdout = (events: ReadonlyArray<unknown>) =>
			events.map((event) => JSON.stringify(event)).join("\n")
		expect(translateCliResult(stdout(prefix), 0)).toMatchObject({
			sessionId,
			outcome: { ok: false },
		})
		expect(
			translateCliResult(
				stdout([
					...prefix,
					{
						type: "turn.completed",
						usage: { input_tokens: 15, output_tokens: 2, cached_input_tokens: 3 },
					},
				]),
				0,
			),
		).toEqual({
			sessionId,
			outcome: {
				ok: true,
				reply: {
					thinking: null,
					input_tokens: 15,
					output_tokens: 2,
					cache_read_input_tokens: 3,
					text: "Ready.",
					stop_reason: { type: "end_turn" },
				},
			},
		})
	})
})
