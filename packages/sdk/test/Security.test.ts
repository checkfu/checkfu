import { describe, expect, it } from "vitest"
import {
	canonicalJson,
	equalConstantTime,
	forbiddenHostname,
	isPublicHostname,
	readBoundedBodyBytes,
	readBoundedBodyResult,
} from "../src/Security.ts"

const streamOf = (...chunks: ReadonlyArray<Uint8Array>) =>
	new ReadableStream<Uint8Array>({
		start(controller) {
			for (const chunk of chunks) {
				controller.enqueue(chunk)
			}
			controller.close()
		},
	})

describe("Security primitives", () => {
	it("enforces byte limits on streaming request bodies", async () => {
		const encoder = new TextEncoder()
		const ok = await readBoundedBodyResult({
			body: streamOf(encoder.encode("hel"), encoder.encode("lo")),
			contentLength: "5",
			maximumBytes: 5,
		})
		expect(ok).toEqual({ ok: true, body: "hello" })

		const tooLargeHeader = await readBoundedBodyBytes({
			body: streamOf(encoder.encode("hello")),
			contentLength: "6",
			maximumBytes: 5,
		})
		expect(tooLargeHeader).toEqual({ ok: false, reason: "too_large" })

		const tooLargeStream = await readBoundedBodyBytes({
			body: streamOf(encoder.encode("hello"), encoder.encode("!")),
			contentLength: null,
			maximumBytes: 5,
		})
		expect(tooLargeStream).toEqual({ ok: false, reason: "too_large" })

		const invalidUtf8 = await readBoundedBodyResult({
			body: streamOf(new Uint8Array([0xff, 0xfe])),
			contentLength: null,
			maximumBytes: 8,
		})
		expect(invalidUtf8.ok).toBe(false)
		if (!invalidUtf8.ok) {
			expect(invalidUtf8.reason).toBe("invalid_utf8")
		}
	})

	it("serializes canonical JSON deterministically without numeric key hoisting", () => {
		expect(canonicalJson({ z: 1, "10": "ten", "2": "two", a: [true, null, { b: 2, a: 1 }] })).toBe(
			'{"10":"ten","2":"two","a":[true,null,{"a":1,"b":2}],"z":1}',
		)
	})

	it("validates public hostnames and rejects localhost, internal suffixes, and IP literals", () => {
		expect(isPublicHostname("api.example.com")).toBe(true)
		expect(isPublicHostname("sub-1.example.co.uk")).toBe(true)
		expect(forbiddenHostname("localhost")).toBe(true)
		expect(forbiddenHostname("svc.internal")).toBe(true)
		expect(forbiddenHostname("printer.local")).toBe(true)
		expect(forbiddenHostname("127.0.0.1")).toBe(true)
		expect(forbiddenHostname("0x7f.0.0.1")).toBe(true)
		expect(forbiddenHostname("::1")).toBe(true)
		expect(isPublicHostname("169.254.169.254")).toBe(false)
		expect(isPublicHostname("API.EXAMPLE.COM")).toBe(false)
	})

	it("compares secrets in constant time", () => {
		expect(equalConstantTime("secret-value", "secret-value")).toBe(true)
		expect(equalConstantTime("secret-value", "secret-valuE")).toBe(false)
		expect(equalConstantTime("short", "longer")).toBe(false)
	})
})
