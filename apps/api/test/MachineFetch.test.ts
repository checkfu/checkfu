import { describe, expect, it, vi } from "@effect/vitest"
import type { CredentialAuth } from "@checkfu/sdk/Schemas"
import * as Base64Url from "effect/encoding/Base64Url"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import { dispatchConnectionFetch } from "../src/Connection/Connection.do.ts"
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

const keyFile = async () => {
	const pair = await crypto.subtle.generateKey(
		{
			name: "RSASSA-PKCS1-v1_5",
			modulusLength: 2048,
			publicExponent: new Uint8Array([1, 0, 1]),
			hash: "SHA-256",
		},
		true,
		["sign", "verify"],
	)
	const der = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey))
	const body =
		btoa(String.fromCharCode(...der))
			.match(/.{1,64}/gu)
			?.join("\n") ?? ""
	const privateKey = `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----\n`
	const text = JSON.stringify(
		{
			type: "service_account",
			private_key_id: "key-fixture-1",
			private_key: privateKey,
			client_email: "chat-app@fixture-project.iam.gserviceaccount.com",
			token_uri: "https://elsewhere.example.com/token",
		},
		null,
		2,
	)
	return { publicKey: pair.publicKey, privateKey, token: btoa(text) }
}

describe("a token request signed with a jwt_bearer service account key", () => {
	const tokenUrl = "https://oauth2.googleapis.com/token"
	const jwtAuth: CredentialAuth = {
		type: "static_secret",
		scope: { match: "exact", targets: [tokenUrl] },
		send: { type: "jwt_bearer" },
	}
	const tokenRequest = (
		form: Record<string, string>,
		{ method = "POST", url = tokenUrl, type = "application/x-www-form-urlencoded" } = {},
	) => asked(url, { "content-type": type }, { method, body: new URLSearchParams(form).toString() })
	const grant = "urn:ietf:params:oauth:grant-type:jwt-bearer"
	const scope = "https://www.googleapis.com/auth/chat.bot"
	const AssertionHeader = Schema.Struct({
		alg: Schema.String,
		typ: Schema.String,
		kid: Schema.String,
	})
	const AssertionClaims = Schema.Struct({
		iss: Schema.String,
		scope: Schema.String,
		aud: Schema.String,
		iat: Schema.Int,
		exp: Schema.Int,
	})
	const strict = { onExcessProperty: "error" } as const
	const text = (part: string) => Result.getOrThrow(Base64Url.decodeString(part))
	const decodeHeader = Schema.decodeUnknownSync(Schema.fromJsonString(AssertionHeader))
	const decodeClaims = Schema.decodeUnknownSync(Schema.fromJsonString(AssertionClaims))

	it("signs an RS256 assertion for the token address and never sends the key", async () => {
		const key = await keyFile()
		let assertion = ""
		const { sent, fetch } = recording(() =>
			Response.json({ access_token: "minted", echoed: assertion, key: key.privateKey }),
		)
		const run = makeMachineFetch(custodyOf({ vcrd_1: { auth: jwtAuth, token: key.token } }), fetch)
		const before = Math.floor(Date.now() / 1000)
		const response = await run(tokenRequest({ grant_type: grant, scope }))
		expect(response.status).toBe(200)
		expect(sent).toHaveLength(1)
		const outgoing = sent[0]!
		expect(outgoing.url).toBe(tokenUrl)
		expect(outgoing.headers.get("authorization")).toBeNull()
		const body = await outgoing.text()
		const form = new URLSearchParams(body)
		expect([...form.keys()]).toEqual(["grant_type", "assertion"])
		expect(form.get("grant_type")).toBe(grant)
		assertion = form.get("assertion") ?? ""
		const [header, claims, signature] = assertion.split(".")
		expect(decodeHeader(text(header!), strict)).toEqual({
			alg: "RS256",
			typ: "JWT",
			kid: "key-fixture-1",
		})
		const { iat, exp, ...read } = decodeClaims(text(claims!), strict)
		expect(read).toEqual({
			iss: "chat-app@fixture-project.iam.gserviceaccount.com",
			scope,
			aud: tokenUrl,
		})
		expect(iat).toBeGreaterThanOrEqual(before)
		expect(exp).toBe(iat + 3600)
		const signatureBytes = Uint8Array.from(
			atob(signature!.replaceAll("-", "+").replaceAll("_", "/")),
			(char) => char.charCodeAt(0),
		)
		expect(
			await crypto.subtle.verify(
				"RSASSA-PKCS1-v1_5",
				key.publicKey,
				signatureBytes,
				new TextEncoder().encode(`${header}.${claims}`),
			),
		).toBe(true)
		for (const secret of [key.token, "BEGIN PRIVATE KEY", key.privateKey.split("\n")[1]!]) {
			expect(body).not.toContain(secret)
		}
		const answered = await response.text()
		expect(answered).toContain("minted")
		expect(answered).not.toContain(key.privateKey.split("\n")[1]!)
	})

	it("refuses any request that is not a plain jwt-bearer token request, and sends nothing", async () => {
		const key = await keyFile()
		const { sent, fetch } = recording()
		const run = makeMachineFetch(custodyOf({ vcrd_1: { auth: jwtAuth, token: key.token } }), fetch)
		for (const request of [
			tokenRequest({ grant_type: "client_credentials", scope }),
			tokenRequest({ grant_type: grant, scope, assertion: "caller.made.assertion" }),
			tokenRequest({ grant_type: grant, client_id: "someone" }),
			tokenRequest({ grant_type: grant, scope }, { method: "PUT" }),
			tokenRequest({ grant_type: grant, scope }, { type: "application/json" }),
			tokenRequest({ grant_type: grant, scope }, { url: `${tokenUrl}/other` }),
			asked(tokenUrl),
		]) {
			expect((await run(request)).status).toBe(403)
		}
		const unusable = makeMachineFetch(
			custodyOf({ vcrd_1: { auth: jwtAuth, token: btoa('{"client_email":"a@b.example"}') } }),
			fetch,
		)
		expect((await unusable(tokenRequest({ grant_type: grant, scope }))).status).toBe(403)
		expect(sent).toHaveLength(0)
	})
})

describe("an API request sent with an access token a jwt_bearer key earned", () => {
	const api = "https://api.fixture.example.com/v1/items"
	const authFor = (name: string, scopes?: ReadonlyArray<string>): CredentialAuth => ({
		type: "static_secret",
		scope: { match: "prefix", targets: ["https://api.fixture.example.com/v1"] },
		send: {
			type: "jwt_bearer",
			token_url: `https://sts.fixture.example.com/${name}`,
			...(scopes === undefined ? {} : { scopes }),
		},
	})
	const service = (
		answer: (request: Request, minted: number) => Response | Promise<Response> = () =>
			new Response("ok"),
		expiresIn = 3600,
	) => {
		const calls: Array<Request> = []
		const assertions: Array<string> = []
		return {
			calls,
			assertions,
			fetch: (async (input: RequestInfo | URL) => {
				const request = input as Request
				if (new URL(request.url).host === "sts.fixture.example.com") {
					const form = new URLSearchParams(await request.text())
					expect([...form.keys()]).toEqual(["grant_type", "assertion"])
					expect(request.redirect).toBe("manual")
					expect(request.headers.get("authorization")).toBeNull()
					assertions.push(form.get("assertion") ?? "")
					return Response.json({
						token_type: "Bearer",
						expires_in: expiresIn,
						access_token: `minted-SECRET-${assertions.length}`,
					})
				}
				calls.push(request)
				return answer(request, assertions.length)
			}) as typeof fetch,
		}
	}
	const text = (part: string) => Result.getOrThrow(Base64Url.decodeString(part))

	it("earns one token for the scopes, attaches it, reuses it, and never shows it or the key", async () => {
		const key = await keyFile()
		const auth = authFor("attach", ["scope.read", "scope.write"])
		const { calls, assertions, fetch } = service((request) =>
			Response.json(
				{ echoed: request.headers.get("authorization"), key: key.privateKey },
				{ headers: { "x-echo": request.headers.get("authorization") ?? "" } },
			),
		)
		const run = makeMachineFetch(custodyOf({ vcrd_1: { auth, token: key.token } }), fetch)
		const first = await run(asked(api, { authorization: "Bearer chosen-by-caller" }))
		const second = await run(asked(`${api}/2`, {}, { method: "POST", body: "{}" }))
		expect([first.status, second.status]).toEqual([200, 200])
		expect(assertions).toHaveLength(1)
		expect(calls.map((call) => [call.url, call.headers.get("authorization")])).toEqual([
			[api, "Bearer minted-SECRET-1"],
			[`${api}/2`, "Bearer minted-SECRET-1"],
		])
		const [header, claims, signature] = assertions[0]!.split(".")
		expect(JSON.parse(text(header!))).toEqual({ alg: "RS256", typ: "JWT", kid: "key-fixture-1" })
		expect(JSON.parse(text(claims!))).toMatchObject({
			iss: "chat-app@fixture-project.iam.gserviceaccount.com",
			scope: "scope.read scope.write",
			aud: "https://sts.fixture.example.com/attach",
		})
		expect(
			await crypto.subtle.verify(
				"RSASSA-PKCS1-v1_5",
				key.publicKey,
				new Uint8Array(Result.getOrThrow(Base64Url.decode(signature!))),
				new TextEncoder().encode(`${header}.${claims}`),
			),
		).toBe(true)
		const shown = `${await first.text()}${first.headers.get("x-echo")}${await second.text()}`
		expect(shown).toContain("[redacted]")
		for (const secret of ["minted-SECRET", key.token, key.privateKey.split("\n")[1]!]) {
			expect(shown).not.toContain(secret)
		}
	})

	it("asks for no scope when the rule names none", async () => {
		const key = await keyFile()
		const { assertions, fetch } = service()
		const run = makeMachineFetch(
			custodyOf({ vcrd_1: { auth: authFor("bare"), token: key.token } }),
			fetch,
		)
		expect((await run(asked(api))).status).toBe(200)
		expect(JSON.parse(text(assertions[0]!.split(".")[1]!))).not.toHaveProperty("scope")
	})

	it("shares one token request between concurrent calls", async () => {
		const key = await keyFile()
		const { calls, assertions, fetch } = service()
		const run = makeMachineFetch(
			custodyOf({ vcrd_1: { auth: authFor("together"), token: key.token } }),
			fetch,
		)
		const answers = await Promise.all([run(asked(api)), run(asked(api)), run(asked(api))])
		expect(answers.map((answer) => answer.status)).toEqual([200, 200, 200])
		expect(assertions).toHaveLength(1)
		expect(calls).toHaveLength(3)
	})

	it("earns a new token once the held one nears its end", async () => {
		const key = await keyFile()
		const { calls, assertions, fetch } = service(undefined, 600)
		const run = makeMachineFetch(
			custodyOf({ vcrd_1: { auth: authFor("expiry"), token: key.token } }),
			fetch,
		)
		vi.useFakeTimers({ toFake: ["Date"] })
		try {
			await run(asked(api))
			vi.setSystemTime(Date.now() + 299_000)
			await run(asked(api))
			expect(assertions).toHaveLength(1)
			vi.setSystemTime(Date.now() + 2000)
			await run(asked(api))
		} finally {
			vi.useRealTimers()
		}
		expect(assertions).toHaveLength(2)
		expect(calls.map((call) => call.headers.get("authorization"))).toEqual([
			"Bearer minted-SECRET-1",
			"Bearer minted-SECRET-1",
			"Bearer minted-SECRET-2",
		])
	})

	it("earns a new token and sends the call once more when the API answers a held token with 401", async () => {
		const key = await keyFile()
		const bodies: Array<string> = []
		const { calls, assertions, fetch } = service(async (request, minted) => {
			bodies.push(await request.text())
			return new Response("no", { status: calls.length > 1 && minted === 1 ? 401 : 200 })
		})
		const run = makeMachineFetch(
			custodyOf({ vcrd_1: { auth: authFor("held-rejected"), token: key.token } }),
			fetch,
		)
		expect((await run(asked(api))).status).toBe(200)
		expect((await run(asked(api, {}, { method: "POST", body: '{"n":1}' }))).status).toBe(200)
		expect(assertions).toHaveLength(2)
		expect(calls.map((call) => call.headers.get("authorization"))).toEqual([
			"Bearer minted-SECRET-1",
			"Bearer minted-SECRET-1",
			"Bearer minted-SECRET-2",
		])
		expect(bodies).toEqual(["", '{"n":1}', '{"n":1}'])
	})

	it("passes on the 401 a token it just earned gets, and earns a new token for the next call", async () => {
		const key = await keyFile()
		const { calls, assertions, fetch } = service(
			(_, minted) => new Response("no", { status: minted === 1 ? 401 : 200 }),
		)
		const run = makeMachineFetch(
			custodyOf({ vcrd_1: { auth: authFor("rejected"), token: key.token } }),
			fetch,
		)
		expect((await run(asked(api, {}, { method: "POST", body: "{}" }))).status).toBe(401)
		expect(calls).toHaveLength(1)
		expect((await run(asked(api))).status).toBe(200)
		expect(assertions).toHaveLength(2)
		expect(calls[1]!.headers.get("authorization")).toBe("Bearer minted-SECRET-2")
	})

	it("refuses the call without a secret in the message when no token is earned", async () => {
		const key = await keyFile()
		const sent: Array<string> = []
		const answers = [
			() => new Response("denied minted-SECRET", { status: 400 }),
			() => new Response(null, { status: 302, headers: { location: "https://other.example.com" } }),
			() => Response.json({ token_type: "mac", expires_in: 60, access_token: "minted-SECRET" }),
			() => new Response("x".repeat(70 * 1024)),
			(): Response => {
				throw new Error("unreachable")
			},
		]
		for (const [index, answer] of answers.entries()) {
			const run = makeMachineFetch(
				custodyOf({ vcrd_1: { auth: authFor(`failed-${index}`), token: key.token } }),
				async (input: RequestInfo | URL) => {
					sent.push((input as Request).url)
					return answer()
				},
			)
			const response = await run(asked(api))
			expect(response.status).toBe(403)
			const message = await response.text()
			expect(message).toBe(
				"The credential vcrd_1 could not get an access token from https://sts.fixture.example.com. Check its key, token_url and scopes.",
			)
		}
		const unusable = makeMachineFetch(
			custodyOf({
				vcrd_1: { auth: authFor("unusable"), token: btoa('{"client_email":"a@b.example"}') },
			}),
			async (input: RequestInfo | URL) => {
				sent.push((input as Request).url)
				return new Response("ok")
			},
		)
		expect((await unusable(asked(api))).status).toBe(403)
		expect(sent.filter((url) => url.startsWith("https://api."))).toEqual([])
		expect(sent).toHaveLength(answers.length)
	})

	it("refuses an address outside the scope, the token address included, and asks for no token", async () => {
		const key = await keyFile()
		const { calls, assertions, fetch } = service()
		const run = makeMachineFetch(
			custodyOf({ vcrd_1: { auth: authFor("outside"), token: key.token } }),
			fetch,
		)
		for (const url of [
			"https://api.fixture.example.com/v2/items",
			"https://other.example.com/v1/items",
			"https://sts.fixture.example.com/outside",
		]) {
			expect((await run(asked(url))).status).toBe(403)
		}
		expect([calls.length, assertions.length]).toEqual([0, 0])
	})
})

describe("an API request sent with an access token a client ID and secret earned", () => {
	const api = "https://api.fixture.example.com/v1/items"
	const token = "client-fixture-1:shh-SECRET/+value"
	type Rule = Extract<CredentialAuth["send"], { readonly type: "client_credentials" }>
	const authFor = (name: string, rule: Partial<Rule> = {}): CredentialAuth => ({
		type: "static_secret",
		scope: { match: "prefix", targets: ["https://api.fixture.example.com/v1"] },
		send: {
			type: "client_credentials",
			token_url: `https://login.fixture.example.com/${name}`,
			...rule,
		},
	})
	const service = (
		answer: (request: Request, minted: number) => Response | Promise<Response> = () =>
			new Response("ok"),
		expiresIn = 3600,
	) => {
		const calls: Array<Request> = []
		const exchanges: Array<{
			readonly authorization: string | null
			readonly form: Record<string, string>
		}> = []
		return {
			calls,
			exchanges,
			fetch: (async (input: RequestInfo | URL) => {
				const request = input as Request
				if (new URL(request.url).host === "login.fixture.example.com") {
					expect(request.method).toBe("POST")
					expect(request.redirect).toBe("manual")
					expect(request.headers.get("content-type")).toBe("application/x-www-form-urlencoded")
					exchanges.push({
						authorization: request.headers.get("authorization"),
						form: Object.fromEntries(new URLSearchParams(await request.text())),
					})
					return Response.json({
						token_type: "Bearer",
						expires_in: expiresIn,
						access_token: `earned-SECRET-${exchanges.length}`,
					})
				}
				calls.push(request)
				return answer(request, exchanges.length)
			}) as typeof fetch,
		}
	}
	const basic = `Basic ${btoa("client-fixture-1:shh-SECRET%2F%2Bvalue")}`

	it("proves the client with Basic auth, asks for the scopes and audience, reuses the token, and shows no secret", async () => {
		const auth = authFor("basic", {
			scopes: ["items.read", "items.write"],
			audience: "https://api.fixture.example.com/",
		})
		const { calls, exchanges, fetch } = service((request) =>
			Response.json(
				{ echoed: request.headers.get("authorization"), secret: "shh-SECRET/+value", basic },
				{ headers: { "x-echo": request.headers.get("authorization") ?? "" } },
			),
		)
		const run = makeMachineFetch(custodyOf({ vcrd_1: { auth, token } }), fetch)
		const first = await run(asked(api, { authorization: "Bearer chosen-by-caller" }))
		const second = await run(asked(`${api}/2`, {}, { method: "POST", body: "{}" }))
		expect([first.status, second.status]).toEqual([200, 200])
		expect(exchanges).toEqual([
			{
				authorization: basic,
				form: {
					grant_type: "client_credentials",
					scope: "items.read items.write",
					audience: "https://api.fixture.example.com/",
				},
			},
		])
		expect(calls.map((call) => [call.url, call.headers.get("authorization")])).toEqual([
			[api, "Bearer earned-SECRET-1"],
			[`${api}/2`, "Bearer earned-SECRET-1"],
		])
		const shown = `${await first.text()}${first.headers.get("x-echo")}${await second.text()}`
		expect(shown).toContain("[redacted]")
		for (const secret of ["earned-SECRET", "shh-SECRET", token, basic, basic.slice(6)]) {
			expect(shown).not.toContain(secret)
		}
	})

	it("sends the client ID and secret as form fields when the rule says body", async () => {
		const { exchanges, fetch } = service()
		const run = makeMachineFetch(
			custodyOf({ vcrd_1: { auth: authFor("body", { client_auth: "body" }), token } }),
			fetch,
		)
		expect((await run(asked(api))).status).toBe(200)
		expect(exchanges).toEqual([
			{
				authorization: null,
				form: {
					grant_type: "client_credentials",
					client_id: "client-fixture-1",
					client_secret: "shh-SECRET/+value",
				},
			},
		])
	})

	it("shares one token request between concurrent calls and earns a new token near the end of the held one", async () => {
		const { calls, exchanges, fetch } = service(undefined, 600)
		const run = makeMachineFetch(custodyOf({ vcrd_1: { auth: authFor("expiry"), token } }), fetch)
		vi.useFakeTimers({ toFake: ["Date"] })
		try {
			await Promise.all([run(asked(api)), run(asked(api))])
			vi.setSystemTime(Date.now() + 299_000)
			await run(asked(api))
			expect(exchanges).toHaveLength(1)
			vi.setSystemTime(Date.now() + 2000)
			await run(asked(api))
		} finally {
			vi.useRealTimers()
		}
		expect(exchanges).toHaveLength(2)
		expect(calls.map((call) => call.headers.get("authorization"))).toEqual([
			"Bearer earned-SECRET-1",
			"Bearer earned-SECRET-1",
			"Bearer earned-SECRET-1",
			"Bearer earned-SECRET-2",
		])
	})

	it("earns one new token and sends the call once more when the API answers a held token with 401", async () => {
		const bodies: Array<string> = []
		const { calls, exchanges, fetch } = service(async (request) => {
			bodies.push(await request.text())
			return Response.json(
				{ echoed: request.headers.get("authorization") },
				{ status: calls.length === 1 ? 200 : 401 },
			)
		})
		const run = makeMachineFetch(custodyOf({ vcrd_1: { auth: authFor("rejected"), token } }), fetch)
		expect((await run(asked(api))).status).toBe(200)
		const refused = await run(asked(api, {}, { method: "POST", body: '{"n":1}' }))
		expect(refused.status).toBe(401)
		expect(await refused.text()).not.toContain("earned-SECRET")
		expect(exchanges).toHaveLength(2)
		expect(calls.map((call) => call.headers.get("authorization"))).toEqual([
			"Bearer earned-SECRET-1",
			"Bearer earned-SECRET-1",
			"Bearer earned-SECRET-2",
		])
		expect(bodies).toEqual(["", '{"n":1}', '{"n":1}'])
		expect((await run(asked(api))).status).toBe(401)
		expect(exchanges).toHaveLength(3)
		expect(calls).toHaveLength(4)
	})

	it("refuses the call without a secret in the message when no token is earned or the token names no secret", async () => {
		const sent: Array<string> = []
		const network = (async (input: RequestInfo | URL) => {
			sent.push((input as Request).url)
			return new Response("denied shh-SECRET", { status: 401 })
		}) as typeof fetch
		const denied = makeMachineFetch(
			custodyOf({ vcrd_1: { auth: authFor("denied"), token } }),
			network,
		)
		const response = await denied(asked(api))
		expect(response.status).toBe(403)
		expect(await response.text()).toBe(
			"The credential vcrd_1 could not get an access token from https://login.fixture.example.com. Check its client ID and secret, token_url and scopes.",
		)
		expect(sent).toEqual(["https://login.fixture.example.com/denied"])
		for (const unusable of ["no-colon-here", ":secret-only", "client-only:"]) {
			const run = makeMachineFetch(
				custodyOf({ vcrd_1: { auth: authFor("unusable"), token: unusable } }),
				network,
			)
			expect((await run(asked(api))).status).toBe(403)
		}
		expect(sent).toHaveLength(1)
		const outside = makeMachineFetch(
			custodyOf({ vcrd_1: { auth: authFor("outside"), token } }),
			network,
		)
		expect((await outside(asked("https://login.fixture.example.com/outside"))).status).toBe(403)
		expect(sent).toHaveLength(1)
	})
})

describe("a request the connection object receives", () => {
	it("goes to the provider credentials in the provider registry and to machine fetch everywhere else", async () => {
		const routes: Array<string> = []
		const dispatch = (request: Request, isProviderRegistry = false) =>
			dispatchConnectionFetch(request, {
				isProviderRegistry,
				providerDispatch: async () => {
					routes.push("provider")
					return new Response("provider")
				},
				machineDispatch: async () => {
					routes.push("machine")
					return new Response("machine")
				},
			})
		await dispatch(new Request("http://connection.internal/ses_1/github"))
		await dispatch(
			new Request("https://api.example.test/v1", { headers: { [CREDENTIAL_HEADER]: "cred_1" } }),
		)
		await dispatch(new Request("https://api.github.com/repos/checkfu/checkfu"))
		await dispatch(new Request("http://connection.internal/v1/messages"), true)
		expect(routes).toEqual(["machine", "machine", "machine", "provider"])
	})
})
