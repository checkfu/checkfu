import { describe, expect, it } from "@effect/vitest"
import { MAX_AUTOMATION_HTTP_OUTPUT_BYTES } from "@checkfu/sdk/Schemas"
import type { CredentialAuth, OpenApiOperation } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { makeVaultApi } from "../src/Connection/VaultApi.ts"
import { makeVaultCatalogPoll } from "../src/Connection/VaultCatalogPoll.ts"
import { credentialRefused } from "../src/Connection/CredentialResolver.ts"
import { makeVaultMcp } from "../src/Connection/VaultMcp.ts"
import type { HeldSecret } from "../src/Connection/SecretCustody.ts"
import type { ApiRequest } from "@checkfu/pi/openapi"
import { ApiAnswer, buildRequest, OPENAPI_USER_AGENT } from "@checkfu/pi/openapi"
import { CREDENTIAL_HEADER } from "../src/Workspace/MachineCredentials.ts"
import { negotiateResponse } from "./helpers/NegotiateResponse.ts"

const TOKEN = "sk_live_secretvalue123"

const auth: CredentialAuth = {
	type: "static_secret",
	scope: { match: "prefix", targets: ["https://api.example.com/v1/"] },
	send: { type: "header", name: "Authorization", value: "Bearer {token}" },
}

const custodyOf = (held: Record<string, HeldSecret>, ended: ReadonlyArray<string> = []) => ({
	read: (id: string) => held[id] ?? null,
	ended: (id: string) => ended.includes(id),
})

const holding = custodyOf({ vcrd_1: { auth, token: TOKEN } })

const utf16Bytes = (input: string) =>
	Uint8Array.from(
		input.split("").flatMap((char) => {
			const code = char.charCodeAt(0)
			return [code & 255, code >> 8]
		}),
	)

const recording = (answer: (request: Request) => Response = () => Response.json({ ok: true })) => {
	const sent: Array<Request> = []
	return {
		sent,
		fetch: (async (input: RequestInfo | URL) => {
			const request = input as Request
			sent.push(request)
			return answer(request)
		}) as typeof fetch,
	}
}

const request = (url: string, extra: Partial<ApiRequest> = {}): ApiRequest => ({
	method: "GET",
	url,
	headers: [["accept", "application/json"]],
	...extra,
})

const report: OpenApiOperation = {
	name: "readReport",
	description: "Read the report status.",
	method: "get",
	path: "/reports",
	parameters: [],
	input_schema: {},
}
const decodeAnswer = Schema.decodeUnknownSync(ApiAnswer)

describe("an API operation called with a vault credential", () => {
	it("names Checkfu in the User-Agent, which some APIs require", async () => {
		const { sent, fetch } = recording()
		await makeVaultApi(holding, fetch)("vcrd_1", request("https://api.example.com/v1/items"))
		expect(sent.map((call) => call.headers.get("user-agent"))).toEqual([OPENAPI_USER_AGENT])
	})

	it("carries the wait a limited response asks for", async () => {
		const url = "https://api.example.com/v1/items"
		const limited = recording(
			() => new Response("slow down", { status: 429, headers: { "retry-after": "12" } }),
		)
		const answer = decodeAnswer(await makeVaultApi(holding, limited.fetch)("vcrd_1", request(url)))
		expect(answer).toMatchObject({ ok: true, status: 429, retry_after: "12" })
		const plain = decodeAnswer(
			await makeVaultApi(holding, recording().fetch)("vcrd_1", request(url)),
		)
		expect(plain).not.toHaveProperty("retry_after")
	})

	it("protects fixed headers from Vault attachment and transport overrides", async () => {
		const url = "https://api.example.com/v1/items"
		const fixed = [["x-api-version", "fixture-v1"]] as const
		const collided: CredentialAuth = {
			...auth,
			send: { type: "header", name: "X-API-Version", value: "{token}" },
		}
		const { sent, fetch } = recording()
		const call = makeVaultApi(
			custodyOf({
				separate: { auth, token: TOKEN },
				collision: { auth: collided, token: "fixture-v1" },
			}),
			fetch,
		)
		const built = request(url, { headers: fixed })
		const dispatch = (
			id: string,
			outgoing: ApiRequest = built,
			expected = fixed as ReadonlyArray<readonly [string, string]>,
		) => call(id, outgoing, undefined, undefined, undefined, expected)

		expect(await dispatch("separate")).toMatchObject({ ok: true })
		expect(await dispatch("collision")).toEqual({ _tag: "fixed_header_refused" })
		expect(
			await dispatch("separate", request(url, { headers: [["X-Api-Version", "fixture-v2"]] })),
		).toEqual({ _tag: "fixed_header_refused" })
		expect(
			await dispatch("separate", request(url, { headers: [["Accept-Encoding", "identity"]] }), [
				["accept-encoding", "identity"],
			]),
		).toEqual({ _tag: "fixed_header_refused" })
		expect(await dispatch("revoked")).toMatchObject({ ok: false })
		expect(sent.map((value) => value.headers.get("x-api-version"))).toEqual(["fixture-v1"])
		expect(sent[0]?.headers.get("authorization")).toBe(`Bearer ${TOKEN}`)
		expect(sent[0]?.redirect).toBe("manual")
	})

	it("cancels a call before dispatch or while its body is streaming", async () => {
		const started = Promise.withResolvers<AbortSignal>()
		const cancelled = Promise.withResolvers<void>()
		const cleanup = Promise.withResolvers<void>()
		let dispatched = 0
		const fetch: typeof globalThis.fetch = async (input) => {
			dispatched++
			const signal = (input as Request).signal
			return new Response(
				new ReadableStream<Uint8Array>({
					pull: () => started.resolve(signal),
					cancel: () => {
						cancelled.resolve()
						return cleanup.promise
					},
				}),
			)
		}
		const calls = makeVaultMcp(holding)
		const call = makeVaultApi(holding, fetch)
		const send = (id: string) =>
			calls.withCall(id, (signal) =>
				call("vcrd_1", request("https://api.example.com/v1/items", { method: "POST" }), signal),
			)
		calls.cancel("early")
		expect(await send("early")).toMatchObject({ ok: false })
		expect(dispatched).toBe(0)
		try {
			const response = send("running")
			const signal = await started.promise
			calls.cancel("running")
			expect(signal.aborted).toBe(true)
			expect(await response).toMatchObject({
				ok: false,
				message: expect.stringContaining("operation may have taken effect"),
			})
			await cancelled.promise
			expect(dispatched).toBe(1)
		} finally {
			cleanup.resolve()
		}
	})

	it("stops reading a streamed Workflow response at its own byte limit", async () => {
		const body = "é".repeat(MAX_AUTOMATION_HTTP_OUTPUT_BYTES)
		const bytes = new TextEncoder().encode(body)
		let cancelled = false
		const { sent, fetch } = recording(
			() =>
				new Response(
					new ReadableStream({
						start(controller) {
							controller.enqueue(bytes)
						},
						cancel() {
							cancelled = true
						},
					}),
					{ headers: { "content-type": "text/plain" } },
				),
		)
		const call = makeVaultApi(holding, fetch)
		const built = request("https://api.example.com/v1/items", { method: "POST" })
		const deadline = AbortSignal.timeout(1000)
		expect(
			decodeAnswer(
				await call("vcrd_1", built, deadline, undefined, MAX_AUTOMATION_HTTP_OUTPUT_BYTES),
			),
		).toMatchObject({
			ok: false,
			too_large: true,
			message: expect.stringContaining("operation may have taken effect"),
		})
		expect(cancelled).toBe(true)
		expect(sent).toHaveLength(1)
		expect(sent[0]?.headers.get("authorization")).toBe(`Bearer ${TOKEN}`)

		const regular = makeVaultApi(holding, recording(() => new Response(bytes)).fetch)
		expect(decodeAnswer(await regular("vcrd_1", built))).toMatchObject({ ok: true, body })
	})

	it("adds the credential by its send rule and sends nothing that names it", async () => {
		const { sent, fetch } = recording()
		const call = makeVaultApi(holding, fetch)
		const answer = await call("vcrd_1", request("https://api.example.com/v1/items?limit=2"))
		expect(answer).toMatchObject({ ok: true, status: 200, body: '{"ok":true}' })
		expect(sent).toHaveLength(1)
		expect(sent[0]?.headers.get("authorization")).toBe(`Bearer ${TOKEN}`)
		expect(sent[0]?.headers.get(CREDENTIAL_HEADER)).toBeNull()
		expect(sent[0]?.headers.get("accept-encoding")).toBe("identity")
		expect(sent[0]?.redirect).toBe("manual")
	})

	it.each([
		{ type: "application/json", body: '"ready"', expected: '"ready"', structured: true },
		{ type: "text/plain", body: `${TOKEN} ready`, expected: "[redacted] ready", structured: false },
		{ type: "application/vnd.report+json", body: '"ready"', expected: '"ready"', structured: true },
	])("negotiates $type through the vault once", async ({ type, body, expected, structured }) => {
		const operation = structured ? { ...report, output_schema: { type: "string" } } : report
		const built = await Effect.runPromise(buildRequest(operation, {}, "https://api.example.com/v1"))
		const { sent, fetch } = recording((request) => negotiateResponse(request, [{ type, body }]))
		const answer = decodeAnswer(await makeVaultApi(holding, fetch)("vcrd_1", built))
		expect(sent).toHaveLength(1)
		expect(sent[0]?.headers.get("authorization")).toBe(`Bearer ${TOKEN}`)
		expect(sent[0]?.headers.get("accept")).toBe(
			new Headers(built.headers.map(([name, value]) => [name, value])).get("accept"),
		)
		expect(answer).toMatchObject({ ok: true, status: 200, body: expected, content_type: type })
		if (structured) {
			expect(answer).toHaveProperty("allow_structured", true)
		} else {
			expect(answer).not.toHaveProperty("allow_structured")
		}
	})

	it("returns an authentic negotiation failure through the vault without retrying", async () => {
		const built = await Effect.runPromise(buildRequest(report, {}, "https://api.example.com/v1"))
		const { sent, fetch } = recording((request) =>
			negotiateResponse(request, [
				{ type: "application/octet-stream", body: new Uint8Array([255, 0]) },
			]),
		)
		const answer = decodeAnswer(await makeVaultApi(holding, fetch)("vcrd_1", built))
		expect(answer).toMatchObject({ ok: true, status: 406, body: "No acceptable representation." })
		expect(sent).toHaveLength(1)
	})

	it("retains display text when a JSON response ends with an incomplete UTF-8 sequence", async () => {
		const { fetch } = recording(
			() =>
				new Response(new Uint8Array([34, 65, 34, 0xe2, 0x82]), {
					headers: { "content-type": "application/json" },
				}),
		)
		const answer = decodeAnswer(
			await makeVaultApi(holding, fetch)("vcrd_1", request("https://api.example.com/v1/items")),
		)
		expect(answer).toMatchObject({
			ok: true,
			status: 200,
			content_type: "application/json",
			body: '"A"�',
		})
		expect(answer).not.toHaveProperty("allow_structured")
	})

	it("does not qualify a malformed JSON response when text redaction repairs its syntax", async () => {
		const token = String.raw`\q`
		const { fetch } = recording(
			() =>
				new Response(String.raw`{"name":"\q"}`, {
					headers: { "content-type": "application/json" },
				}),
		)
		const call = makeVaultApi(custodyOf({ vcrd_1: { auth, token } }), fetch)
		const answer = decodeAnswer(await call("vcrd_1", request("https://api.example.com/v1/items")))
		expect(answer).toMatchObject({
			ok: true,
			status: 200,
			content_type: "application/json",
			body: '{"name":"[redacted]"}',
		})
		expect(answer).not.toHaveProperty("allow_structured")
	})

	it("refuses an address outside the credential's scope before sending anything", async () => {
		const { sent, fetch } = recording()
		const call = makeVaultApi(holding, fetch)
		const answer = await call("vcrd_1", request("https://api.example.com/v2/items"))
		expect(answer).toEqual({
			ok: false,
			message: "The credential vcrd_1 is not for https://api.example.com.",
			no_effect: true,
		})
		expect(sent).toEqual([])
	})

	it("does not say a request had no effect when the API gave no answer", async () => {
		const offline = (() => Promise.reject(new Error("offline"))) as typeof fetch
		const answer = decodeAnswer(
			await makeVaultApi(holding, offline)(
				"vcrd_1",
				request("https://api.example.com/v1/items", { method: "POST", body: "{}" }),
			),
		)
		expect(answer).toMatchObject({ ok: false })
		expect(answer).not.toHaveProperty("no_effect")
	})

	it("refuses a credential that was archived", async () => {
		const { sent, fetch } = recording()
		const call = makeVaultApi(custodyOf({}, ["vcrd_1"]), fetch)
		const answer = await call("vcrd_1", request("https://api.example.com/v1/items"))
		expect(answer).toMatchObject({ ok: false })
		expect(sent).toEqual([])
	})

	it("keeps the token out of the answer's headers and body", async () => {
		const { fetch } = recording(
			() =>
				new Response(`{"echo":"Bearer ${TOKEN}"}`, {
					status: 401,
					headers: { "content-type": "application/json", "x-seen": TOKEN },
				}),
		)
		const call = makeVaultApi(holding, fetch)
		const answer = await call("vcrd_1", request("https://api.example.com/v1/me"))
		expect(JSON.stringify(answer)).not.toContain(TOKEN)
		expect(answer).toMatchObject({ ok: true, status: 401 })
	})

	it("redacts decoded credential text in a non-UTF-8 response", async () => {
		const type = "text/plain; charset=utf-16le"
		const { fetch } = recording(
			() => new Response(utf16Bytes(`${TOKEN} costs €`), { headers: { "content-type": type } }),
		)
		const call = makeVaultApi(holding, fetch)
		const answer = await call("vcrd_1", request("https://api.example.com/v1/me"))
		expect(answer).toMatchObject({
			ok: true,
			status: 200,
			content_type: type,
			body: "[redacted] costs €",
		})
		expect(JSON.stringify(answer)).not.toContain(TOKEN)
	})

	it("selects the private charset before redaction and removes decoded matches", async () => {
		const token = "a"
		const { fetch } = recording(
			() =>
				new Response(utf16Bytes("a costs €"), {
					headers: { "content-type": "text/plain; charset=utf-16le" },
				}),
		)
		const call = makeVaultApi(custodyOf({ vcrd_1: { auth, token } }), fetch)
		const answer = await call("vcrd_1", request("https://api.example.com/v1/me"))
		expect(answer).toMatchObject({ ok: true, body: "***** costs €" })
	})

	it("redacts alternate JSON escape spellings before the tool can read structured content", async () => {
		const escaped = Array.from(
			TOKEN,
			(char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
		).join("")
		const { fetch } = recording(
			() =>
				new Response(utf16Bytes(`{"test":"${escaped}","cost":"€"}`), {
					headers: { "content-type": "text/plain; charset=utf-16le" },
				}),
		)
		const call = makeVaultApi(holding, fetch)
		expect(await call("vcrd_1", request("https://api.example.com/v1/me"))).toMatchObject({
			ok: true,
			body: '{"test":"[redacted]","cost":"€"}',
		})
	})

	it("does not follow a redirect, and reports where it pointed", async () => {
		const { sent, fetch } = recording(
			() =>
				new Response(null, { status: 302, headers: { location: "https://elsewhere.example/x" } }),
		)
		const call = makeVaultApi(holding, fetch)
		const answer = await call("vcrd_1", request("https://api.example.com/v1/moved"))
		expect(sent).toHaveLength(1)
		expect(answer).toMatchObject({ ok: true, status: 302, location: "https://elsewhere.example/x" })
	})

	it("reports an invalid request before sending it", async () => {
		const { sent, fetch } = recording()
		const call = makeVaultApi(holding, fetch)
		const answer = await call(
			"vcrd_1",
			request("https://api.example.com/v1/items", { method: "GET", body: "{}" }),
		)
		expect(answer).toEqual({ ok: false, message: "The API request could not be built." })
		expect(sent).toEqual([])
	})

	it("refuses a compressed answer it could not check for the token", async () => {
		const cleanup = Promise.withResolvers<void>()
		const cancelled = Promise.withResolvers<void>()
		const { fetch } = recording(
			() =>
				new Response(
					new ReadableStream({
						cancel: () => {
							cancelled.resolve()
							return cleanup.promise
						},
					}),
					{ headers: { "content-encoding": "gzip" } },
				),
		)
		const call = makeVaultApi(holding, fetch)
		try {
			const answer = await call("vcrd_1", request("https://api.example.com/v1/zip"))
			expect(answer).toMatchObject({ ok: false })
			await cancelled.promise
		} finally {
			cleanup.resolve()
		}
	})
})

describe("a catalog poll called with a vault credential", () => {
	it("checks the saved authorization at dispatch and refuses to fall back to an unbound read", async () => {
		const repo = {
			auth: {
				...auth,
				scope: { match: "prefix", targets: ["https://api.github.com/repos/fixture/sample/"] },
			} satisfies CredentialAuth,
			token: TOKEN,
		}
		const holding = custodyOf({ vcrd_1: repo })
		const { sent, fetch } = recording(() => Response.json([]))
		const options = {
			source: "github",
			poll: "updated_issues",
			inputs: { owner: "fixture", repo: "sample" },
			settings: {},
			cursor: null,
			nowMs: Date.parse("2026-12-07T12:00:00Z"),
		}
		const revision = "fixture-revision"
		let active: string | null = revision
		const poll = makeVaultCatalogPoll(holding, fetch, async (_, __, ___, expected) =>
			expected === active
				? { held: repo, valid: () => active === expected }
				: credentialRefused("Changed"),
		)
		expect(await poll("vcrd_1", options, undefined, revision)).toMatchObject({ ok: true })
		expect(sent).toHaveLength(1)
		active = "replacement-revision"
		expect(await poll("vcrd_1", options, undefined, revision)).toMatchObject({ ok: false })
		active = null
		expect(await poll("vcrd_1", options, undefined, revision)).toMatchObject({ ok: false })
		expect(
			await makeVaultCatalogPoll(holding, fetch)("vcrd_1", options, undefined, revision),
		).toMatchObject({ ok: false })
		expect(sent).toHaveLength(1)
	})

	it("builds a bounded page through the vault, redacts the payload, and keeps pagination on the catalog URL", async () => {
		const repoHolding = custodyOf({
			vcrd_1: {
				auth: {
					...auth,
					scope: { match: "prefix", targets: ["https://api.github.com/repos/fixture/sample/"] },
				},
				token: TOKEN,
			},
		})
		let count = 0
		const { sent, fetch } = recording(() => {
			count++
			return Response.json(
				count === 1 ? [] : [{ id: 42, updated_at: "2026-12-07T12:00:01Z", body: TOKEN }],
				{
					headers: count === 2 ? { link: '<https://outside.example/path?page=2>; rel="next"' } : {},
				},
			)
		})
		const poll = makeVaultCatalogPoll(repoHolding, fetch)
		const options = {
			source: "github",
			poll: "updated_issues",
			inputs: { owner: "fixture", repo: "sample" },
			settings: {},
			cursor: null,
			nowMs: Date.parse("2026-12-07T12:00:00Z"),
		}
		const initial = await poll("vcrd_1", options)
		expect(initial).toMatchObject({ ok: true, items: [] })
		if (!initial.ok) {
			throw new Error("Could not initialize the fixture poll.")
		}
		const page = await poll("vcrd_1", { ...options, cursor: initial.cursor })
		expect(page).toMatchObject({ ok: true, items: [{ id: "42", payload: { body: "[redacted]" } }] })
		if (!page.ok) {
			throw new Error("Could not read the fixture poll page.")
		}
		expect(JSON.stringify(page)).not.toContain(TOKEN)
		await poll("vcrd_1", { ...options, cursor: page.cursor })
		expect(sent).toHaveLength(3)
		expect(sent.map((request) => request.headers.get("user-agent"))).toEqual(
			Array.from({ length: 3 }, () => OPENAPI_USER_AGENT),
		)
		expect(
			sent.every((request) => request.headers.get("authorization") === `Bearer ${TOKEN}`),
		).toBe(true)
		expect(sent[2]?.redirect).toBe("manual")
		const next = new URL(sent[2]!.url)
		expect(next.origin).toBe("https://api.github.com")
		expect(next.pathname).toBe("/repos/fixture/sample/issues")
		expect(next.searchParams.get("page")).toBe("2")
		expect(next.searchParams.get("per_page")).toBe("50")
		expect(
			await poll("vcrd_1", { ...options, inputs: { owner: "unrelated", repo: "sample" } }),
		).toMatchObject({ ok: false })
		expect(sent).toHaveLength(3)
	})
})
