import * as Schema from "effect/Schema"
import { describe, expect, it } from "vitest"
import { OpenApiBaseUrl } from "../src/Protocol/ProtocolSchemas.ts"
import { parseProviderBaseUrl } from "../src/Providers/Fetch.ts"

const DISALLOWED_HTTPS_URLS = [
	"https://metadata.internal",
	"https://metadata.internal.",
	"https://metadata",
	"https://printer.local",
	"https://host.arpa",
	"https://home.arpa",
	"https://host.localdomain",
	"https://host.localdomain.",
	"https://localhost",
	"https://sub.localhost",
	"https://127.0.0.1",
	"https://[::1]",
	"https://169.254.169.254",
	"https://[64:ff9b::169.254.169.254]",
	"https://[fec0::1]",
	"https://[2002:7f00:1::]",
	"https://[::7f00:1]",
	"https://[::127.0.0.1]",
	"https://[ff02::1]",
	"https://[::ffff:127.0.0.1]",
	"https://[::ffff:169.254.169.254]",
	"https://192.0.0.1",
	"https://198.18.0.1",
	"https://224.0.0.1",
	"https://255.255.255.255",
] as const

describe("parseProviderBaseUrl SSRF host validation", () => {
	it.each(DISALLOWED_HTTPS_URLS)(
		"rejects disallowed private, reserved, or local host %s with allowLoopbackHttp: false",
		(url) => {
			expect(() => parseProviderBaseUrl(url, { allowLoopbackHttp: false })).toThrow(
				"Refusing private or loopback host",
			)
		},
	)

	it("allows public HTTPS provider base URLs", () => {
		expect(parseProviderBaseUrl("https://api.openai.com/v1", { allowLoopbackHttp: false })).toBe(
			"https://api.openai.com/v1",
		)
		expect(parseProviderBaseUrl("https://api.openai.com/v1/", { allowLoopbackHttp: false })).toBe(
			"https://api.openai.com/v1",
		)
		expect(
			parseProviderBaseUrl("https://[2606:4700:4700::1111]/v1", { allowLoopbackHttp: false }),
		).toBe("https://[2606:4700:4700::1111]/v1")
		expect(parseProviderBaseUrl("https://1.1.1.1/v1", { allowLoopbackHttp: false })).toBe(
			"https://1.1.1.1/v1",
		)
	})

	it("allows loopback HTTP only when allowLoopbackHttp is true and still refuses non-loopback or HTTPS private hosts", () => {
		expect(() =>
			parseProviderBaseUrl("http://127.0.0.1:8080", { allowLoopbackHttp: false }),
		).toThrow("must use https://")
		expect(() => parseProviderBaseUrl("http://[::1]:8080", { allowLoopbackHttp: false })).toThrow(
			"must use https://",
		)

		expect(parseProviderBaseUrl("http://127.0.0.1:8080", { allowLoopbackHttp: true })).toBe(
			"http://127.0.0.1:8080",
		)
		expect(parseProviderBaseUrl("http://[::1]:8080/v1/", { allowLoopbackHttp: true })).toBe(
			"http://[::1]:8080/v1",
		)

		for (const refused of [
			"http://10.0.0.1:8080",
			"http://metadata.internal:8080",
			"http://localhost:8080",
			"https://127.0.0.1",
			"https://[::1]",
			"https://localhost",
			"https://metadata.internal",
			"https://host.localdomain",
		]) {
			expect(() => parseProviderBaseUrl(refused, { allowLoopbackHttp: true })).toThrow(TypeError)
		}
	})

	it("refuses .localdomain and reserved hosts in ProtocolSchemas OpenApiBaseUrl", () => {
		const isValidOpenApiBaseUrl = Schema.is(OpenApiBaseUrl)
		expect(isValidOpenApiBaseUrl("https://api.openai.com/v1")).toBe(true)
		for (const url of DISALLOWED_HTTPS_URLS) {
			expect(isValidOpenApiBaseUrl(url), url).toBe(false)
		}
	})
})
