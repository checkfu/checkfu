import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { ERRORS } from "../src/Api.ts"
import Checkfu from "../src/Checkfu.ts"
import { CheckfuClient } from "../src/Effect.ts"
import { ERROR_CODES } from "../src/ErrorCodes.ts"
import {
	APIConnectionError,
	APIConnectionTimeoutError,
	APIError,
	APIUserAbortError,
	AuthenticationError,
	BadRequestError,
	CheckfuConfigError,
	CheckfuError,
	ConflictError,
	InternalServerError,
	NotFoundError,
	PayloadTooLargeError,
	PermissionDeniedError,
	RateLimitError,
	ServiceUnavailableError,
	UnexpectedStatusError,
	UnprocessableEntityError,
	UnsupportedMediaTypeError,
	PaginationCursorCycleError,
	decodeApiErrorEnvelope,
	isAPIError,
	isAPIStatusError,
	isApiErrorEnvelope,
	isCheckfuError,
} from "../src/Errors.ts"
import { WebhookVerificationError } from "../src/WebhookSignature.ts"

describe("error hierarchy", () => {
	it("makes connection, timeout and abort errors API errors without a status", () => {
		const failures = [
			new APIConnectionError({ message: "offline" }),
			new APIConnectionTimeoutError({ message: "slow" }),
			new APIUserAbortError({ message: "stopped" }),
		]
		for (const failure of failures) {
			expect(failure).toBeInstanceOf(APIError)
			expect(failure).toBeInstanceOf(CheckfuError)
			expect(isAPIError(failure)).toBe(true)
			expect(isAPIStatusError(failure)).toBe(false)
			expect([failure.status, failure.code, failure.headers, failure.requestId]).toEqual([
				undefined,
				undefined,
				undefined,
				undefined,
			])
		}
		expect(new APIConnectionTimeoutError({ message: "slow" })).toBeInstanceOf(APIConnectionError)
		expect(new APIUserAbortError({ message: "stopped" })).not.toBeInstanceOf(APIConnectionError)
		expect(new NotFoundError({ status: 404, message: "m" })).not.toBeInstanceOf(APIConnectionError)
	})

	it("keeps SDK-side failures outside APIError", () => {
		const failures = [
			new CheckfuConfigError({ message: "bad config" }),
			new PaginationCursorCycleError({ message: "cycle" }),
			new WebhookVerificationError({ message: "bad signature" }),
			new CheckfuError("no page"),
		]
		for (const failure of failures) {
			expect(failure).toBeInstanceOf(CheckfuError)
			expect(failure).not.toBeInstanceOf(APIError)
		}
		expect(new Error("other")).not.toBeInstanceOf(CheckfuError)
	})

	it("reads error response headers through a Headers object", async () => {
		const client = new Checkfu({
			apiKey: "ck_test_key",
			maxRetries: 0,
			fetch: async () =>
				Response.json(
					{ type: "error", error: { type: "not_found_error", message: "missing" } },
					{ status: 404, headers: { "request-id": "req_404", "x-extra": "yes" } },
				),
		})
		try {
			const error: unknown = await client.agents.retrieve("agent_missing").then(
				() => undefined,
				(error_: unknown) => error_,
			)
			expect(error).toBeInstanceOf(NotFoundError)
			if (!isAPIStatusError(error)) {
				throw new Error("expected an HTTP error")
			}
			expect(error.headers).toBeInstanceOf(Headers)
			expect(error.headers?.get("request-id")).toBe("req_404")
			expect(error.headers?.get("X-Extra")).toBe("yes")
		} finally {
			await client.close()
		}
	})
})

describe("errors for a non-2xx response", () => {
	const fields = { message: "m", requestId: "req_1", body: "raw body" }

	it("recognizes every well-formed response code, also one newer than the SDK", () => {
		const error = { type: "invalid_request_error", message: "m" }
		expect(isApiErrorEnvelope({ type: "error", error })).toBe(true)
		for (const code of Object.values(ERROR_CODES)) {
			expect(isApiErrorEnvelope({ type: "error", error: { ...error, code } })).toBe(true)
		}
		expect(isApiErrorEnvelope({ type: "error", error: { ...error, code: "newer_code" } })).toBe(
			true,
		)
		for (const code of [404, "", "Not a code"]) {
			expect(isApiErrorEnvelope({ type: "error", error: { ...error, code } })).toBe(false)
		}
	})

	it.each([
		{ sent: "resource_not_found", code: "resource_not_found" },
		{ sent: "newer_code", code: "newer_code" },
		{ sent: 7, code: undefined },
		{ sent: undefined, code: undefined },
	])("answers the code $sent as error.code in both clients", async ({ sent, code }) => {
		const options = {
			apiKey: "ck_test",
			baseURL: "http://localhost:1337",
			maxRetries: 0,
			fetch: async () =>
				Response.json(
					{ type: "error", error: { type: "not_found_error", message: "missing", code: sent } },
					{ status: 404 },
				),
		}
		const client = new Checkfu(options)
		const promised: unknown = await client.agents
			.retrieve("agent_1")
			.catch((error: unknown) => error)
		await client.close()
		const failed = await Effect.runPromise(
			Effect.flatMap(CheckfuClient, (effect) =>
				Effect.flip(effect.agents.retrieve("agent_1")),
			).pipe(Effect.provide(CheckfuClient.layerFetch(options))),
		)
		for (const error of [promised, failed]) {
			if (!(error instanceof APIError)) {
				throw new Error("expected an API error")
			}
			expect([error.status, error.message, error.code]).toEqual([404, "missing", code])
		}
	})

	it("preserves the Automation blocking a reviewed archive in the SDK error body", async () => {
		const error = {
			type: "conflict_error",
			message: "The archive was refused.",
			code: ERROR_CODES.automationDependencyInUse,
			automation_id: "auto_1",
		}
		const envelope = { type: "error", error, request_id: "req_1" }
		const client = new Checkfu({
			apiKey: "ck_test",
			baseURL: "http://localhost:1337",
			maxRetries: 0,
			fetch: async () => Response.json(envelope, { status: 409 }),
		})
		try {
			await expect(client.environments.archive("env_1")).rejects.toMatchObject({
				status: 409,
				body: envelope,
			})
		} finally {
			await client.close()
		}
	})

	const bothFail = async (
		fetch: () => Promise<Response>,
		call: "retrieve" | "pause",
		maxRetries = 0,
	): Promise<ReadonlyArray<unknown>> => {
		const options = { apiKey: "ck_test", baseURL: "http://localhost:1337", maxRetries, fetch }
		const client = new Checkfu(options)
		const promised: unknown = await (
			call === "pause" ? client.automations.pause("auto_1") : client.agents.retrieve("agent_1")
		).catch((error: unknown) => error)
		await client.close()
		const request = Effect.gen(function* () {
			const effect = yield* CheckfuClient
			return call === "pause"
				? yield* Effect.flip(effect.automations.pause("auto_1"))
				: yield* Effect.flip(effect.agents.retrieve("agent_1"))
		})
		const failed = await Effect.runPromise(
			Effect.provide(request, CheckfuClient.layerFetch(options)),
		)
		return [promised, failed]
	}

	it.each([
		["retrieve", "GET http://localhost:1337/v1/agents/agent_1", ""],
		[
			"pause",
			"POST http://localhost:1337/v1/automations/auto_1/pause",
			" It may have been done: look before you repeat it.",
		],
	] as const)(
		"says that the connection failed when the answer to a %s stops half-way",
		async (call, sent, warning) => {
			const cut = async () =>
				new Response(
					new ReadableStream({
						start: (body) => body.enqueue(new TextEncoder().encode('{"id":')),
						pull: (body) => body.error(Object.assign(new Error("no"), { code: "ECONNRESET" })),
					}),
					{ headers: { "content-type": "application/json" } },
				)
			for (const error of await bothFail(cut, call)) {
				expect(error).toMatchObject({
					_tag: "APIConnectionError",
					retryable: true,
					message: `The connection failed with ECONNRESET (${sent}). Check the address and your network.${warning}`,
				})
			}
		},
	)

	it.each([
		["a web page", "<!doctype html>\n<title>Sign in</title>", "text/html"],
		["an empty body", "", "application/json"],
	])("says that a write answered with %s may have been done", async (_, body, type) => {
		const page = async () => new Response(body, { headers: { "content-type": type } })
		for (const error of await bothFail(page, "pause")) {
			expect(error).toMatchObject({
				_tag: "APIConnectionError",
				message: expect.stringMatching(
					/[^.]\. It may have been done: look before you repeat it\.$/u,
				),
			})
		}
		for (const error of await bothFail(page, "retrieve")) {
			expect(error).toMatchObject({
				_tag: "APIConnectionError",
				message: expect.not.stringContaining("may have been done"),
			})
		}
	})

	it("sends a write without a key once when a web page answers it", async () => {
		let sent = 0
		const fetch = async () => {
			sent += 1
			return new Response("<!doctype html>", { headers: { "content-type": "text/html" } })
		}
		await bothFail(fetch, "pause", 2)
		expect(sent).toBe(2)
	})

	it.each([
		[
			"<!doctype html>\n<html>\n<head><title>502 Bad Gateway</title></head></html>",
			"502 Bad Gateway",
		],
		["<html><body>Sorry</body></html>", "a web page answered instead of the API"],
	])("says what a gateway's web page is about", async (page, said) => {
		for (const error of await bothFail(
			async () => new Response(page, { status: 502 }),
			"retrieve",
		)) {
			expect(error).toMatchObject({ status: 502, message: `HTTP 502: ${said}`, body: page })
		}
	})

	it.each([
		["ECONNRESET", " It may have been done: look before you repeat it."],
		["ConnectionRefused", ""],
		["ENOTFOUND", ""],
	])("says after %s whether a write may have been done", async (code, warning) => {
		const lost = async () => {
			throw Object.assign(new Error("no"), { code })
		}
		const client = new Checkfu({
			apiKey: "ck_test",
			baseURL: "http://localhost:1337",
			maxRetries: 0,
			fetch: lost,
		})
		const start = `The connection failed with ${code}`
		const check = "Check the address and your network."
		try {
			await expect(client.agents.create({ name: "A", model: "gpt-4o-mini" })).rejects.toMatchObject(
				{ message: `${start} (POST http://localhost:1337/v1/agents). ${check}${warning}` },
			)
			await expect(client.agents.list({ limit: 1 })).rejects.toMatchObject({
				message: `${start} (GET http://localhost:1337/v1/agents). ${check}`,
			})
		} finally {
			await client.close()
		}
	})

	it.each([
		["on the error, as Bun does", Object.assign(new Error("no"), { code: "ConnectionRefused" })],
		[
			"on its cause, as Node does",
			new TypeError("fetch failed", {
				cause: Object.assign(new Error("no"), { code: "ConnectionRefused" }),
			}),
		],
	])("says why a request got no answer when the code is %s", async (_, cause) => {
		const client = new Checkfu({
			apiKey: "ck_test",
			baseURL: "http://localhost:1337",
			maxRetries: 0,
			fetch: async () => {
				throw cause
			},
		})
		try {
			await expect(client.agents.list({ limit: 1 })).rejects.toMatchObject({
				_tag: "APIConnectionError",
				message:
					"The connection failed with ConnectionRefused (GET http://localhost:1337/v1/agents). Check the address and your network.",
				cause,
			})
		} finally {
			await client.close()
		}
	})

	const warning = " It may have been done: look before you repeat it."
	const agent = { name: "A", model: "gpt-4o-mini" }
	const connectionError = (code: string) => Object.assign(new Error("no"), { code })
	/** What the Promise and the Effect client say when a request fails after `attempts`. */
	const messagesAfter = async (
		attempts: ReadonlyArray<(signal: AbortSignal | null | undefined) => Promise<Response>>,
		method: "create" | "list",
		timeout: number,
		callerKey?: { readonly idempotencyKey: string },
	) => {
		const options = () => {
			let sent = 0
			return {
				apiKey: "ck_test",
				baseURL: "http://localhost:1337",
				maxRetries: attempts.length - 1,
				timeout,
				fetch: (async (_url: RequestInfo | URL, init?: RequestInit) => {
					const answer = attempts[sent]
					sent += 1
					if (answer === undefined) {
						throw new Error("sent too often")
					}
					return answer(init?.signal)
				}) as typeof globalThis.fetch,
			}
		}
		const client = new Checkfu(options())
		const failed: unknown = await (
			method === "create"
				? client.agents.create(agent, callerKey)
				: client.agents.list({ limit: 1 })
		).then(
			() => undefined,
			(error: unknown) => error,
		)
		await client.close()
		const effectFailed = await Effect.runPromise(
			Effect.gen(function* () {
				const { agents } = yield* CheckfuClient
				return yield* method === "create"
					? Effect.flip(agents.create(agent, callerKey))
					: Effect.flip(agents.list({ limit: 1 }))
			}).pipe(Effect.provide(CheckfuClient.layerFetch(options()))),
		)
		return [failed instanceof Error ? failed.message : failed, effectFailed.message]
	}
	const stalled = (signal: AbortSignal | null | undefined) =>
		new Promise<Response>((_resolve, reject) => {
			signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")))
		})
	const fails = (code: string) => async (): Promise<Response> => {
		throw connectionError(code)
	}
	const answers = (status: number) => async () => new Response("", { status })

	it("says after a timeout that a write may have been done", async () => {
		for (const message of await messagesAfter([stalled], "create", 20)) {
			expect(message).toMatch(
				/^Request timed out after 20 ?m\w*\. It may have been done: look before/u,
			)
		}
		for (const message of await messagesAfter([stalled], "list", 20)) {
			expect(message).toMatch(/^Request timed out after 20 ?m\w*\.$/u)
		}
	})

	it.each([
		["a cut connection", fails("ECONNRESET"), "create", warning],
		["a 502", answers(502), "create", warning],
		["a refused connection", fails("ECONNREFUSED"), "create", ""],
		["a cut connection", fails("ECONNRESET"), "list", ""],
	] as const)(
		"remembers %s when the last attempt is refused (%#)",
		async (_, first, method, said) => {
			const verb = method === "create" ? "POST" : "GET"
			const message = `The connection failed with ECONNREFUSED (${verb} http://localhost:1337/v1/agents). Check the address and your network.${said}`
			expect(await messagesAfter([first, fails("ECONNREFUSED")], method, 5000)).toEqual([
				message,
				message,
			])
		},
	)

	it("does not warn about a write that the caller can repeat with its own key", async () => {
		const key = { idempotencyKey: "mine" }
		for (const attempts of [
			[stalled],
			[fails("ECONNRESET")],
			[fails("ECONNRESET"), fails("ECONNREFUSED")],
			[async () => new Response("<!doctype html>")],
		]) {
			for (const message of await messagesAfter(attempts, "create", 300, key)) {
				expect(message).toMatch(/^(?:Request timed out|The connection failed|Decode|Response )/u)
				expect(message).not.toContain("may have been done")
			}
		}
	})

	it("keeps a refusal when a response includes an unrecognized code", async () => {
		const error = { type: "invalid_request_error", message: "This request was refused." }
		const envelope = { type: "error", error: { ...error, code: "other" }, request_id: "req_1" }
		expect(decodeApiErrorEnvelope(envelope)).toMatchObject({ value: { ...envelope, error } })
		expect(Schema.encodeUnknownResult(ERRORS[400])(envelope)._tag).toBe("Failure")
		const client = new Checkfu({
			apiKey: "ck_test",
			baseURL: "http://localhost:1337",
			maxRetries: 0,
			fetch: async () => Response.json(envelope, { status: 400 }),
		})
		try {
			await expect(
				client.agents.create({ name: "Test", model: "test-model" }),
			).rejects.toMatchObject({
				status: 400,
				message: error.message,
				requestID: envelope.request_id,
				body: { ...envelope, error },
			})
		} finally {
			await client.close()
		}
	})

	it("keeps the server's message for a status the operation does not declare", async () => {
		const envelope = {
			type: "error",
			error: { type: "invalid_request_error", message: "Repository access is not configured" },
		}
		const cases = [
			{
				response: () => Response.json(envelope, { status: 412 }),
				status: 412,
				message: envelope.error.message,
			},
			{
				response: () => new Response("upstream error\n", { status: 502 }),
				status: 502,
				message: "HTTP 502: upstream error",
			},
		]
		for (const entry of cases) {
			const client = new Checkfu({
				apiKey: "ck_test",
				baseURL: "http://localhost:1337",
				maxRetries: 0,
				fetch: async () => entry.response(),
			})
			try {
				await expect(client.agents.list()).rejects.toMatchObject({
					status: entry.status,
					message: entry.message,
				})
			} finally {
				await client.close()
			}
		}
	})

	it("says which statuses may succeed later, and exposes the request id and body", () => {
		const errors = [
			[new BadRequestError({ ...fields, status: 400 }), "BadRequestError", 400, false],
			[new AuthenticationError({ ...fields, status: 401 }), "AuthenticationError", 401, false],
			[new PermissionDeniedError({ ...fields, status: 403 }), "PermissionDeniedError", 403, false],
			[new NotFoundError({ ...fields, status: 404 }), "NotFoundError", 404, false],
			[new ConflictError({ ...fields, status: 409 }), "ConflictError", 409, false],
			[new PayloadTooLargeError({ ...fields, status: 413 }), "PayloadTooLargeError", 413, false],
			[
				new UnsupportedMediaTypeError({ ...fields, status: 415 }),
				"UnsupportedMediaTypeError",
				415,
				false,
			],
			[
				new UnprocessableEntityError({ ...fields, status: 422 }),
				"UnprocessableEntityError",
				422,
				false,
			],
			[new RateLimitError({ ...fields, status: 429 }), "RateLimitError", 429, true],
			[new InternalServerError({ ...fields, status: 500 }), "InternalServerError", 500, true],
			[new InternalServerError({ ...fields, status: 504 }), "InternalServerError", 504, true],
			[
				new ServiceUnavailableError({ ...fields, status: 503 }),
				"ServiceUnavailableError",
				503,
				true,
			],
			[new UnexpectedStatusError({ ...fields, status: 408 }), "UnexpectedStatusError", 408, true],
			[new UnexpectedStatusError({ ...fields, status: 418 }), "UnexpectedStatusError", 418, false],
		] as const
		for (const [error, tag, status, retryable] of errors) {
			expect([error._tag, error.name, String(error), error.status, error.retryable]).toEqual([
				tag,
				tag,
				`${tag}: m`,
				status,
				retryable,
			])
			expect(error.requestID).toBe("req_1")
			expect(error.error).toBe("raw body")
			expect(isAPIError(error) && isCheckfuError(error)).toBe(true)
		}
		expect(new Set(errors.map(([error]) => error.constructor)).size).toBe(12)
		expect(new NotFoundError({ ...fields, status: 404 })).not.toBeInstanceOf(BadRequestError)
	})
})

describe("errors for a declared status whose body is not an error envelope", () => {
	const failWith = async (
		response: () => Response,
		request: (client: Checkfu) => PromiseLike<object> = (client) => client.agents.list(),
		maxRetries = 0,
	) => {
		let calls = 0
		const client = new Checkfu({
			apiKey: "ck_test",
			baseURL: "http://localhost:1337",
			maxRetries,
			fetch: async () => {
				calls++
				return response()
			},
		})
		try {
			const error = await request(client).then(
				() => undefined,
				(error_: unknown) => (error_ instanceof Error ? error_ : undefined),
			)
			return { calls, error }
		} finally {
			await client.close()
		}
	}

	it("reports the text of a 503", async () => {
		const { error } = await failWith(() => new Response("no healthy upstream", { status: 503 }))
		expect(error).toBeInstanceOf(ServiceUnavailableError)
		expect(error).toMatchObject({
			status: 503,
			message: "HTTP 503: no healthy upstream",
			body: "no healthy upstream",
		})
	})

	it("reports the first line of an HTML 500 and keeps the whole page in body", async () => {
		const page = `<h1>Internal error</h1>\n<p>${"x".repeat(400)}</p>`
		const { error } = await failWith(
			() => new Response(page, { status: 500, headers: { "content-type": "text/html" } }),
		)
		expect(error).toBeInstanceOf(InternalServerError)
		expect(error).toMatchObject({ message: "HTTP 500: <h1>Internal error</h1>", body: page })
		const long = await failWith(() => new Response("y".repeat(500), { status: 500 }))
		expect(long.error).toMatchObject({ message: `HTTP 500: ${"y".repeat(300)}` })
	})

	it("reports a 404 whose body is an empty object", async () => {
		const { error } = await failWith(
			() => Response.json({}, { status: 404 }),
			(client) => client.agents.retrieve("agent_1"),
		)
		expect(error).toBeInstanceOf(NotFoundError)
		expect(error).toMatchObject({ status: 404, message: "HTTP 404: {}", body: "{}" })
	})

	it("still prefers an error envelope", async () => {
		const envelope = {
			type: "error",
			error: { type: "not_found_error", message: "Agent agent_1 not found." },
			request_id: "req_1",
		}
		const { error } = await failWith(
			() => Response.json(envelope, { status: 404 }),
			(client) => client.agents.retrieve("agent_1"),
		)
		expect(error).toMatchObject({ status: 404, message: envelope.error.message })
	})

	it("keeps an error for an empty 503 and retries it", async () => {
		const { calls, error } = await failWith(
			() => new Response(null, { status: 503, headers: { "retry-after-ms": "0" } }),
			undefined,
			2,
		)
		expect(calls).toBe(3)
		expect(error).toBeInstanceOf(ServiceUnavailableError)
		expect(error).toMatchObject({ status: 503 })
	})

	it("retries a 503 with text and reports the last text", async () => {
		let attempt = 0
		const { calls, error } = await failWith(
			() => {
				attempt++
				return new Response(`upstream ${attempt}`, {
					status: 503,
					headers: { "retry-after-ms": "0" },
				})
			},
			undefined,
			1,
		)
		expect(calls).toBe(2)
		expect(error).toMatchObject({ message: "HTTP 503: upstream 2" })
	})

	it("keeps the redirect message", async () => {
		const { error } = await failWith(
			() => new Response(null, { status: 307, headers: { location: "https://elsewhere.test" } }),
		)
		expect(error).toMatchObject({ status: 307 })
		expect(String(error)).toContain("redirects are not followed")
	})
})

describe("messages of a request that got no API answer", () => {
	it.each([
		{ status: 500, message: "HTTP 500 (GET https://api.example.test/v1/agents)" },
		{
			status: 302,
			message:
				"HTTP 302 redirect (GET https://api.example.test/v1/agents): redirects are not followed. Check baseURL.",
		},
	])("names the request for an empty $status", async ({ status, message }) => {
		const client = new Checkfu({
			apiKey: "ck_test",
			baseURL: "https://api.example.test",
			maxRetries: 0,
			fetch: async () =>
				new Response(null, { status, headers: { location: "https://example.test/" } }),
		})
		await expect(client.agents.list()).rejects.toMatchObject({ status, message })
		await client.close()
	})

	it("says that the client was closed, before a request and during one", async () => {
		const sent = Promise.withResolvers<void>()
		const client = new Checkfu({
			apiKey: "ck_test",
			baseURL: "https://api.example.test",
			fetch: (_input, init) => {
				const answer = Promise.withResolvers<Response>()
				init?.signal?.addEventListener("abort", () => answer.reject(init.signal?.reason))
				sent.resolve()
				return answer.promise
			},
		})
		const closed = { _tag: "APIUserAbortError", message: "This client was closed." }
		const running = expect(client.agents.retrieve("agent_1")).rejects.toMatchObject(closed)
		await sent.promise
		await client.close()
		await running
		await expect(client.agents.retrieve("agent_1")).rejects.toMatchObject(closed)
	})
})
