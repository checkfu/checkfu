import { describe, expect, it } from "@effect/vitest"
import type { CredentialAuth } from "@checkfu/sdk/Schemas"
import { makeMachineFetch } from "../src/Connection/MachineFetch.ts"
import type { HeldSecret } from "../src/Connection/SecretCustody.ts"
import { CREDENTIAL_HEADER } from "../src/Workspace/MachineCredentials.ts"

const TOKEN = "ghp_SecretValue123"

const headerAuth: CredentialAuth = {
	type: "static_secret",
	scope: { match: "prefix", targets: ["https://api.github.com/"] },
	send: { type: "header", name: "Authorization", value: "Bearer {token}" },
}
const basicAuth: CredentialAuth = {
	type: "static_secret",
	scope: { match: "prefix", targets: ["https://acme.example.com/api"] },
	send: { type: "basic", username: "{token}", password: "X" },
}
const pathAuth: CredentialAuth = {
	type: "static_secret",
	scope: { match: "prefix", targets: ["https://acme.example.com/api"] },
	send: { type: "path_prefix", prefix: "/session-{token}" },
}

const queryAuth: CredentialAuth = {
	type: "static_secret",
	scope: { match: "prefix", targets: ["https://acme.example.com/api"] },
	send: { type: "query", name: "api_key" },
}

const custodyOf = (held: Record<string, HeldSecret>, ended: ReadonlyArray<string> = []) => ({
	read: (id: string) => held[id] ?? null,
	ended: (id: string) => ended.includes(id),
})

const asked = (url: string, headers: Record<string, string> = {}, init: RequestInit = {}) =>
	new Request(url, { ...init, headers: { [CREDENTIAL_HEADER]: "vcrd_1", ...headers } })

const recording = (answer: () => Response = () => new Response("ok")) => {
	const sent: Array<Request> = []
	return {
		sent,
		fetch: (async (input: RequestInfo | URL) => {
			sent.push(input as Request)
			return answer()
		}) as typeof fetch,
	}
}

describe("a machine request sent with a vault credential", () => {
	it("replaces the placeholder the tool sent with the credential's header", async () => {
		const { sent, fetch } = recording()
		const run = makeMachineFetch(custodyOf({ vcrd_1: { auth: headerAuth, token: TOKEN } }), fetch)
		const response = await run(
			asked("https://api.github.com/user", { authorization: "Bearer checkfu-credential-vcrd_1" }),
		)
		expect(response.status).toBe(200)
		expect(sent).toHaveLength(1)
		expect(sent[0]?.headers.get("authorization")).toBe(`Bearer ${TOKEN}`)
		expect(sent[0]?.headers.get(CREDENTIAL_HEADER)).toBeNull()
		expect(sent[0]?.redirect).toBe("manual")
	})

	it("sends Basic auth built from the templates", async () => {
		const { sent, fetch } = recording()
		const run = makeMachineFetch(custodyOf({ vcrd_1: { auth: basicAuth, token: TOKEN } }), fetch)
		await run(asked("https://acme.example.com/api/tickets"))
		expect(sent[0]?.headers.get("authorization")).toBe(`Basic ${btoa(`${TOKEN}:X`)}`)
	})

	it("scrubs the decoded components of a pre-encoded Basic authorization credential", async () => {
		const account = "fixture-identifier"
		const password = "fixture-private:password"
		const token = btoa(`${account}:${password}`)
		const authorization = `Basic ${token}`
		const { sent, fetch } = recording(() =>
			Response.json(
				{ account, password, authorization },
				{
					headers: { "x-echoed-identity": account },
				},
			),
		)
		const auth: CredentialAuth = {
			...basicAuth,
			send: { type: "header", name: "Authorization", value: "Basic {token}" },
		}
		const run = makeMachineFetch(custodyOf({ vcrd_1: { auth, token } }), fetch)
		const response = await run(asked("https://acme.example.com/api/tickets"))
		expect(sent).toHaveLength(1)
		expect(sent[0]?.headers.get("authorization")).toBe(authorization)
		expect(response.headers.get("x-echoed-identity")).not.toContain(account)
		const body = await response.text()
		for (const secret of [account, password, token]) {
			expect(body).not.toContain(secret)
		}
	})

	it("attaches a scoped path credential only to the outbound request and scrubs an echoed path", async () => {
		const pathToken = "12345:test_value"
		const { sent, fetch } = recording(
			() =>
				new Response(`/session-${pathToken}/api/tickets`, {
					headers: { "x-provider-path": `/session-${pathToken}/api/tickets` },
				}),
		)
		const run = makeMachineFetch(custodyOf({ vcrd_1: { auth: pathAuth, token: pathToken } }), fetch)
		const request = asked(
			"https://acme.example.com/api/tickets?limit=2",
			{},
			{
				method: "POST",
				body: "plain request",
			},
		)
		const response = await run(request)
		expect(sent).toHaveLength(1)
		expect(sent[0]?.url).toBe(`https://acme.example.com/session-${pathToken}/api/tickets?limit=2`)
		expect(sent[0]?.method).toBe("POST")
		expect(await sent[0]?.text()).toBe("plain request")
		expect(sent[0]?.redirect).toBe("manual")
		expect(request.url).toBe("https://acme.example.com/api/tickets?limit=2")
		expect(response.headers.get("x-provider-path")).not.toContain(pathToken)
		expect(await response.text()).not.toContain(pathToken)
		expect((await run(asked("https://acme.example.com/other"))).status).toBe(403)
		expect(sent).toHaveLength(1)
	})

	it("sets a query credential only on the outbound address and scrubs every echo of it", async () => {
		const queryToken = "k3y/with+odd &chars=1"
		const encoded = encodeURIComponent(queryToken)
		const { sent, fetch } = recording(
			() =>
				new Response(`you asked for /api/tickets?api_key=${encoded} with ${queryToken}`, {
					status: 302,
					headers: { location: `https://acme.example.com/login?api_key=${encoded}` },
				}),
		)
		const run = makeMachineFetch(
			custodyOf({ vcrd_1: { auth: queryAuth, token: queryToken } }),
			fetch,
		)
		const request = asked(
			"https://acme.example.com/api/tickets?flag&api_key=mine&q=a%20b&api_key=again&API_KEY=kept",
		)
		const response = await run(request)
		expect(sent).toHaveLength(1)
		expect(sent[0]?.url).toBe(
			`https://acme.example.com/api/tickets?flag&q=a%20b&API_KEY=kept&api_key=${encoded}`,
		)
		expect(new URL(sent[0]!.url).searchParams.getAll("api_key")).toEqual([queryToken])
		expect(sent[0]?.headers.has("authorization")).toBe(false)
		expect(sent[0]?.redirect).toBe("manual")
		expect(request.url).not.toContain(encoded)
		const location = response.headers.get("location") ?? ""
		const body = await response.text()
		for (const recorded of [location, body]) {
			expect(recorded).not.toContain(queryToken)
			expect(recorded).not.toContain(encoded)
		}
		expect(location).toContain("https://acme.example.com/login?api_key=")
	})

	it("matches a query credential's scope on the address the caller sent", async () => {
		const { sent, fetch } = recording()
		const exact: CredentialAuth = {
			...queryAuth,
			scope: { match: "exact", targets: ["https://acme.example.com/api/tickets?page=1"] },
		}
		const run = makeMachineFetch(custodyOf({ vcrd_1: { auth: exact, token: TOKEN } }), fetch)
		expect((await run(asked("https://acme.example.com/api/tickets?page=1"))).status).toBe(200)
		expect(sent[0]?.url).toBe(`https://acme.example.com/api/tickets?page=1&api_key=${TOKEN}`)
		const refused = await run(asked(`https://acme.example.com/api/tickets?page=1&api_key=${TOKEN}`))
		expect(refused.status).toBe(403)
		expect(await refused.text()).not.toContain(TOKEN)
		const elsewhere = await run(asked("https://other.example.com/api/tickets?page=1"))
		expect(elsewhere.status).toBe(403)
		expect(sent).toHaveLength(1)
	})

	it("keeps a query credential out of the answer when the service cannot be reached", async () => {
		const run = makeMachineFetch(
			custodyOf({ vcrd_1: { auth: queryAuth, token: TOKEN } }),
			async (input) => {
				throw new Error(`could not reach ${new Request(input).url}`)
			},
		)
		const response = await run(asked("https://acme.example.com/api/tickets"))
		expect(response.status).toBe(502)
		expect(await response.text()).not.toContain(TOKEN)
	})

	it("refuses a path credential with a token that cannot occupy one path segment", async () => {
		const { sent, fetch } = recording()
		const run = makeMachineFetch(
			custodyOf({ vcrd_1: { auth: pathAuth, token: "sample/token" } }),
			fetch,
		)
		expect((await run(asked("https://acme.example.com/api/tickets"))).status).toBe(403)
		expect(sent).toEqual([])
	})

	it("refuses an address outside the credential's scope before sending anything", async () => {
		const { sent, fetch } = recording()
		const run = makeMachineFetch(custodyOf({ vcrd_1: { auth: headerAuth, token: TOKEN } }), fetch)
		const response = await run(asked("https://evil.example/collect"))
		expect(response.status).toBe(403)
		expect(sent).toEqual([])
	})

	it("refuses a request that names no credential", async () => {
		const { sent, fetch } = recording()
		const run = makeMachineFetch(custodyOf({ vcrd_1: { auth: headerAuth, token: TOKEN } }), fetch)
		const response = await run(new Request("https://api.github.com/user"))
		expect(response.status).toBe(403)
		expect(sent).toEqual([])
	})

	it("says why an ended or empty credential can't be used, and sends nothing", async () => {
		const { sent, fetch } = recording()
		const ended = await makeMachineFetch(
			custodyOf({}, ["vcrd_1"]),
			fetch,
		)(asked("https://api.github.com/user"))
		const empty = await makeMachineFetch(custodyOf({}), fetch)(asked("https://api.github.com/user"))
		expect([ended.status, empty.status]).toEqual([403, 403])
		expect(await ended.text()).toContain("archived or deleted")
		expect(await empty.text()).toContain("holds no token")
		expect(sent).toEqual([])
	})

	it("keeps the token out of the response headers and passes the body through", async () => {
		const { fetch } = recording(
			() =>
				new Response("body stays", {
					status: 302,
					headers: {
						location: `https://api.github.com/next?token=${TOKEN}`,
						"x-echo": `Bearer ${TOKEN}`,
						[`x-echo-${TOKEN}`]: "received",
					},
				}),
		)
		const run = makeMachineFetch(custodyOf({ vcrd_1: { auth: headerAuth, token: TOKEN } }), fetch)
		const response = await run(asked("https://api.github.com/user"))
		expect(response.status).toBe(302)
		expect(await response.text()).toBe("body stays")
		expect([...response.headers.values()].join(" ")).not.toContain(TOKEN)
		expect(response.headers.has(`x-echo-${TOKEN}`)).toBe(false)
	})

	it("drops a response header whose name contains a URL-encoded token", async () => {
		const token = "Mixed/Case:Token"
		const name = `x-echo-${encodeURIComponent(token)}`
		const { fetch } = recording(
			() => new Response("body", { headers: { [name]: "echo", "x-safe": "kept" } }),
		)
		const run = makeMachineFetch(custodyOf({ vcrd_1: { auth: headerAuth, token } }), fetch)
		const response = await run(asked("https://api.github.com/user"))

		expect(response.headers.has(name)).toBe(false)
		expect(response.headers.get("x-safe")).toBe("kept")
	})

	const streamed = (chunks: ReadonlyArray<Uint8Array>, headers: Record<string, string> = {}) =>
		recording(
			() =>
				new Response(
					new ReadableStream<Uint8Array>({
						start(controller) {
							for (const chunk of chunks) {
								controller.enqueue(chunk)
							}
							controller.close()
						},
					}),
					{ headers },
				),
		)
	const bytes = (text: string) => new TextEncoder().encode(text)

	it("redacts the token from a body that echoes it, and drops the length", async () => {
		const echoed = `{"auth":"Bearer ${TOKEN}","again":"${TOKEN}"}`
		const { fetch } = streamed([bytes(echoed)], { "content-length": String(echoed.length) })
		const run = makeMachineFetch(custodyOf({ vcrd_1: { auth: headerAuth, token: TOKEN } }), fetch)
		const response = await run(asked("https://api.github.com/user"))
		expect(response.headers.get("content-length")).toBeNull()
		expect(await response.text()).toBe(`{"auth":"[redacted]","again":"[redacted]"}`)
	})

	it("redacts a token split across two chunks", async () => {
		const { fetch } = streamed([
			bytes(`before ${TOKEN.slice(0, 7)}`),
			bytes(`${TOKEN.slice(7)} after`),
		])
		const run = makeMachineFetch(custodyOf({ vcrd_1: { auth: headerAuth, token: TOKEN } }), fetch)
		const response = await run(asked("https://api.github.com/user"))
		expect(await response.text()).toBe("before [redacted] after")
	})

	it("passes a binary body through byte for byte", async () => {
		const binary = Uint8Array.from({ length: 4096 }, (_, index) => (index * 31 + 7) % 256)
		const { fetch } = streamed([binary.subarray(0, 1000), binary.subarray(1000)])
		const run = makeMachineFetch(custodyOf({ vcrd_1: { auth: headerAuth, token: TOKEN } }), fetch)
		const response = await run(asked("https://api.github.com/user"))
		expect(new Uint8Array(await response.arrayBuffer())).toEqual(binary)
	})

	it("redacts the base64 Basic form", async () => {
		const encoded = btoa(`${TOKEN}:X`)
		const { fetch } = streamed([
			bytes(`seen: Basic ${encoded.slice(0, 5)}`),
			bytes(encoded.slice(5)),
		])
		const run = makeMachineFetch(custodyOf({ vcrd_1: { auth: basicAuth, token: TOKEN } }), fetch)
		const response = await run(asked("https://acme.example.com/api/tickets"))
		const text = await response.text()
		expect(text).toBe("seen: [redacted]")
		expect(text).not.toContain(encoded)
	})

	it.each(["deflate", "zstd"])(
		"asks for an uncompressed body and refuses a %s one, which it can't check",
		async (encoding) => {
			const { sent, fetch } = recording(
				() => new Response(`${TOKEN} packed`, { headers: { "content-encoding": encoding } }),
			)
			const run = makeMachineFetch(custodyOf({ vcrd_1: { auth: headerAuth, token: TOKEN } }), fetch)
			const response = await run(
				asked("https://api.github.com/user", { "accept-encoding": "gzip, br, zstd" }),
			)
			expect(sent[0]?.headers.get("accept-encoding")).toBe("identity")
			expect(response.status).toBe(502)
			const text = await response.text()
			expect(text).toContain("compressed body")
			expect(text).not.toContain(TOKEN)
		},
	)

	it("drops the host, forwarding and range headers the machine sent", async () => {
		const { sent, fetch } = recording()
		const run = makeMachineFetch(custodyOf({ vcrd_1: { auth: headerAuth, token: TOKEN } }), fetch)
		await run(
			asked("https://api.github.com/user", {
				forwarded: "for=10.0.0.1;host=evil.example",
				"x-forwarded-host": "evil.example",
				"x-forwarded-for": "10.0.0.1",
				"x-forwarded-proto": "http",
				"x-real-ip": "10.0.0.1",
				range: "bytes=0-3",
				"if-range": "etag",
				"x-probe": "kept",
			}),
		)
		const headers = sent[0]?.headers
		for (const name of [
			"forwarded",
			"x-forwarded-host",
			"x-forwarded-for",
			"x-forwarded-proto",
			"x-real-ip",
			"range",
			"if-range",
		]) {
			expect(headers?.get(name)).toBeNull()
		}
		expect(headers?.get("x-probe")).toBe("kept")
	})

	it("answers 502 when the service can't be reached", async () => {
		const run = makeMachineFetch(
			custodyOf({ vcrd_1: { auth: headerAuth, token: TOKEN } }),
			async () => {
				throw new TypeError("fetch failed")
			},
		)
		const response = await run(asked("https://api.github.com/user"))
		expect(response.status).toBe(502)
		expect(await response.text()).toContain("https://api.github.com could not be reached")
	})

	it("keeps the token out of the status text", async () => {
		const { fetch } = recording(() => new Response("", { status: 401, statusText: `Bad ${TOKEN}` }))
		const run = makeMachineFetch(custodyOf({ vcrd_1: { auth: headerAuth, token: TOKEN } }), fetch)
		const response = await run(asked("https://api.github.com/user"))
		expect(response.status).toBe(401)
		expect(response.statusText).not.toContain(TOKEN)
	})

	it("redacts across a 2 MiB body in small chunks, and keeps everything else", async () => {
		const filler = "abcdefghijklmnopqrstuvwxyz0123456789".repeat(1024)
		const text = Array.from(
			{ length: 56 },
			(_, index) => `${filler}${index % 7 === 0 ? TOKEN : ""}`,
		)
			.join("\n")
			.padEnd(2 * 1024 * 1024, "-")
		const whole = bytes(text)
		const chunks = Array.from({ length: Math.ceil(whole.length / 4093) }, (_, index) =>
			whole.subarray(index * 4093, (index + 1) * 4093),
		)
		const { fetch } = streamed(chunks)
		const run = makeMachineFetch(custodyOf({ vcrd_1: { auth: headerAuth, token: TOKEN } }), fetch)
		const started = performance.now()
		const received = await (await run(asked("https://api.github.com/user"))).text()
		expect(performance.now() - started).toBeLessThan(2000)
		expect(received).toBe(text.replaceAll(TOKEN, "[redacted]"))
	})
})
