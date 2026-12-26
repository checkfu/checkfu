import { describe, expect, it } from "@effect/vitest"
import { CheckfuConfigError } from "@checkfu/sdk/Errors"
import * as HttpClientError from "effect/http/HttpClientError"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import {
	AUTH_EXIT_CODE,
	CONFLICT_EXIT_CODE,
	FAILURE_EXIT_CODE,
	NOT_FOUND_EXIT_CODE,
	RETRY_EXIT_CODE,
	USAGE_EXIT_CODE,
	apiFailure,
	formatApiErrorEnvelope,
	formatClientError,
} from "../src/Errors.ts"

describe("formatClientError", () => {
	it.each([
		[{ code: "ConnectionRefused" }, "The connection failed with ConnectionRefused"],
		[{}, "The connection failed"],
	])("says why a request got no answer and what to check", (extra, start) => {
		const request = HttpClientRequest.get("http://127.0.0.1:9/v1/agents")
		const reason = new HttpClientError.TransportError({
			request,
			cause: Object.assign(new TypeError("fetch failed"), extra),
		})
		const failure = formatClientError(new HttpClientError.HttpClientError({ reason }))
		expect(failure.exitCode).toBe(RETRY_EXIT_CODE)
		expect(failure.message).toBe(
			`${start} (GET http://127.0.0.1:9/v1/agents). Check the address and your network.`,
		)
	})

	it("answers a header that cannot be sent as a wrong setting", () => {
		const refused = new CheckfuConfigError({ message: "Invalid value for the x-test header." })
		const reason = new HttpClientError.TransportError({
			request: HttpClientRequest.post("http://127.0.0.1:9/v1/runs"),
			cause: refused,
			description: refused.message,
		})
		const failure = formatClientError(new HttpClientError.HttpClientError({ reason }))
		expect(failure.exitCode).toBe(USAGE_EXIT_CODE)
		expect(failure.message).toBe(refused.message)
	})

	it("says that a lost write may have been done", () => {
		const reason = new HttpClientError.TransportError({
			request: HttpClientRequest.post("http://127.0.0.1:9/v1/runs"),
			cause: Object.assign(new TypeError("fetch failed"), { code: "ECONNRESET" }),
		})
		expect(formatClientError(new HttpClientError.HttpClientError({ reason })).message).toBe(
			"The connection failed with ECONNRESET (POST http://127.0.0.1:9/v1/runs). Check the address and your network. It may have been done: look before you repeat it.",
		)
	})
})

describe("formatClientError after a gateway's answer", () => {
	const answered = (method: "GET" | "POST", status: number, ownKey?: boolean) => {
		const request = HttpClientRequest.make(method)("http://127.0.0.1:9/v1/runs")
		const response = HttpClientResponse.fromWeb(request, new Response("", { status }))
		const [message, ...others] = [
			new HttpClientError.StatusCodeError({ request, response }),
			new HttpClientError.DecodeError({
				request,
				response,
				description: "undeclared status code",
			}),
		].map((reason) =>
			formatClientError(new HttpClientError.HttpClientError({ reason }), undefined, ownKey),
		)
		expect(others.map((other) => other.message)).toEqual([message?.message])
		return message ?? expect.unreachable()
	}

	it("keeps where a redirect points", () => {
		const request = HttpClientRequest.get("http://127.0.0.1:9/v1/runs")
		const reason = new HttpClientError.StatusCodeError({
			request,
			response: HttpClientResponse.fromWeb(request, new Response("", { status: 302 })),
			description: "Moved to https://new.example.",
		})
		expect(formatClientError(new HttpClientError.HttpClientError({ reason })).message).toContain(
			"Moved to https://new.example.",
		)
	})

	it.each([
		["POST", 502, "HTTP 502 Bad Gateway. It may have been done: look before you repeat it."],
		[
			"POST",
			503,
			"HTTP 503 Service Unavailable. It may have been done: look before you repeat it.",
		],
		["POST", 504, "HTTP 504 Gateway Timeout. It may have been done: look before you repeat it."],
		["GET", 502, "HTTP 502 Bad Gateway; try again."],
		["GET", 503, "HTTP 503 Service Unavailable; try again."],
	] as const)("tells what to do after a %s met %i", (method, status, said) => {
		const failure = answered(method, status)
		expect(failure.message).toBe(`The API answered ${said}`)
		expect(failure.exitCode).toBe(RETRY_EXIT_CODE)
	})

	it("warns about a write that met a 408, as the SDKs do", () => {
		expect(answered("POST", 408).message).toBe(
			"The API answered HTTP 408. It may have been done: look before you repeat it.",
		)
	})

	it("says to repeat a write that was given its own key", () => {
		expect(answered("POST", 503, true).message).toBe(
			"The API answered HTTP 503 Service Unavailable; try again with the same --idempotency-key.",
		)
		const reason = new HttpClientError.TransportError({
			request: HttpClientRequest.post("http://127.0.0.1:9/v1/runs"),
			cause: Object.assign(new TypeError("fetch failed"), { code: "ECONNRESET" }),
		})
		expect(
			formatClientError(new HttpClientError.HttpClientError({ reason }), undefined, true).message,
		).toBe(
			"The connection failed with ECONNRESET (POST http://127.0.0.1:9/v1/runs). Check the address and your network. Then try again with the same --idempotency-key.",
		)
	})
})

describe("formatApiErrorEnvelope", () => {
	it("appends the request id when present", () => {
		const failure = formatApiErrorEnvelope({
			type: "error",
			error: { type: "internal_error", message: "Internal server error." },
			request_id: "req_0123456789abcdef01234567",
		})
		expect(failure.message).toBe(
			"API error (500 internal_error): Internal server error. [request_id: req_0123456789abcdef01234567]",
		)
	})

	it("omits the suffix when request_id is absent", () => {
		const failure = formatApiErrorEnvelope({
			type: "error",
			error: { type: "internal_error", message: "Internal server error." },
		})
		expect(failure.message).toBe("API error (500 internal_error): Internal server error.")
	})

	it("places the request id after batch error details", () => {
		const failure = formatApiErrorEnvelope({
			type: "error",
			error: { type: "conflict_error", message: "Conflict." },
			accepted: [{}],
			failed_index: 1,
			request_id: "req_abc",
		})
		expect(failure.message).toBe(
			"API error (409 conflict_error): Conflict. (1 event(s) accepted, failed_index=1) [request_id: req_abc]",
		)
	})

	it("prefers observedStatus while keeping the request id suffix", () => {
		const failure = formatApiErrorEnvelope(
			{
				type: "error",
				error: { type: "internal_error", message: "Bad gateway." },
				request_id: "req_502",
			},
			502,
		)
		expect(failure.message).toBe(
			"API error (502 internal_error): Bad gateway. [request_id: req_502]",
		)
	})

	it("omits unsafe or oversized request ids", () => {
		const unsafeIds = ["", "req with space", "req_\u001b[31m", "req_\nnext", "a".repeat(129)]
		for (const requestId of unsafeIds) {
			const failure = formatApiErrorEnvelope({
				type: "error",
				error: { type: "internal_error", message: "Internal server error." },
				request_id: requestId,
			})
			expect(failure.message).not.toContain("[request_id:")
		}
	})

	it.each([
		[400, FAILURE_EXIT_CODE],
		[401, AUTH_EXIT_CODE],
		[403, AUTH_EXIT_CODE],
		[404, NOT_FOUND_EXIT_CODE],
		[409, CONFLICT_EXIT_CODE],
		[412, CONFLICT_EXIT_CODE],
		[429, RETRY_EXIT_CODE],
		[500, FAILURE_EXIT_CODE],
		[502, RETRY_EXIT_CODE],
		[503, RETRY_EXIT_CODE],
		[504, RETRY_EXIT_CODE],
	] as const)("classifies HTTP %i as exit code %i", (status, code) => {
		expect(apiFailure(status, "api_error", "Request failed.").exitCode).toBe(code)
	})
})
