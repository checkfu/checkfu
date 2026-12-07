import { describe, expect, it } from "@effect/vitest"
import { MAX_AUTOMATION_HTTP_OUTPUT_BYTES } from "@checkfu/sdk/Schemas"
import type { CredentialAuth, OpenApiOperation } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { makeVaultApi } from "../src/Connection/VaultApi.ts"
import { makeVaultCatalogPoll } from "../src/Connection/VaultCatalogPoll.ts"
import { makeVaultMcp } from "../src/Connection/VaultMcp.ts"
import type { HeldSecret } from "../src/Connection/SecretCustody.ts"
import type { ApiRequest } from "@checkfu/harnesses/openapi"
import { ApiAnswer, buildRequest } from "@checkfu/harnesses/openapi"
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
		})
		expect(sent).toEqual([])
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

	it("keeps WorkOS directory event requests in scope through a bounded catch-up", async () => {
		const endpoint = "https://api.workos.com/events"
		const directoryHolding = custodyOf({
			vcrd_1: {
				auth: { ...auth, scope: { match: "prefix", targets: [endpoint] } },
				token: TOKEN,
			},
		})
		const event = {
			object: "event",
			id: "event_01EHZNVPK3SFK441A1RGBFSHRT",
			event: "dsync.user.updated",
			created_at: "2027-01-06T11:59:55.125Z",
			data: { id: "directory_user_fixture", object: "directory_user" },
		}
		const page = (data: ReadonlyArray<typeof event> = [], after: string | null = null) => ({
			object: "list",
			data,
			list_metadata: { after },
		})
		let receipt = page()
		const { sent, fetch } = recording(() => Response.json(receipt))
		const poll = makeVaultCatalogPoll(directoryHolding, fetch)
		const options = {
			source: "workos",
			poll: "directory_user_changes",
			inputs: {},
			settings: {},
			cursor: null,
			nowMs: Date.parse("2026-12-07T12:00:00.125Z"),
		}
		const initial = await poll("vcrd_1", options)
		expect(initial).toMatchObject({ ok: true, items: [] })
		if (!initial.ok) {
			throw new Error("Could not initialize the WorkOS fixture poll.")
		}
		const catchUp = { ...options, nowMs: Date.parse("2027-01-07T12:00:00.125Z") }
		const emptyWindow = await poll("vcrd_1", { ...catchUp, cursor: initial.cursor })
		expect(emptyWindow).toMatchObject({ ok: true, items: [] })
		if (!emptyWindow.ok) {
			throw new Error("Could not read the empty WorkOS catch-up window.")
		}
		receipt = page([event], event.id)
		expect(await poll("vcrd_1", { ...catchUp, cursor: emptyWindow.cursor })).toMatchObject({
			ok: true,
			items: [{ id: event.id, occurredAt: event.created_at, payload: event }],
		})
		expect(
			await poll("vcrd_1", { ...catchUp, cursor: "https://outside.example/events" }),
		).toMatchObject({
			ok: false,
		})

		expect(sent).toHaveLength(3)
		for (const outbound of sent) {
			const target = new URL(outbound.url)
			expect(target.origin + target.pathname).toBe(endpoint)
			expect(outbound.method).toBe("GET")
			expect(outbound.redirect).toBe("manual")
			expect(outbound.headers.get("authorization")).toBe(`Bearer ${TOKEN}`)
			expect(outbound.headers.has(CREDENTIAL_HEADER)).toBe(false)
		}
		const fixedQuery = { events: "dsync.user.created,dsync.user.updated", limit: "10" }
		expect(sent.map((outbound) => Object.fromEntries(new URL(outbound.url).searchParams))).toEqual([
			{ ...fixedQuery, range_start: "2026-12-07T12:00:00.125Z" },
			{
				...fixedQuery,
				range_start: "2026-12-07T12:00:00.125Z",
				range_end: "2027-01-06T11:59:55.125Z",
			},
			{ ...fixedQuery, range_start: "2027-01-06T11:59:55.124Z" },
		])
	})

	it("reads one PagerDuty creation window with the regional vault key and rejects a bad receipt", async () => {
		const endpoint = "https://api.pagerduty.com/incidents"
		const incidentHolding = custodyOf({
			vcrd_1: {
				auth: {
					type: "static_secret",
					scope: { match: "prefix", targets: [endpoint] },
					send: { type: "header", name: "Authorization", value: "Token token={token}" },
				},
				token: TOKEN,
			},
		})
		const existing = { id: "POLD123", incident_number: 1234, created_at: "2026-12-07T12:00:00Z" }
		const created = { id: "PT4KHLK", incident_number: 1235, created_at: "2026-12-07T12:00:01Z" }
		const boundary = { id: "PEND123", incident_number: 1236, created_at: "2026-12-07T12:00:10Z" }
		let incidents = [existing]
		let offset = 0
		const { sent, fetch } = recording(() =>
			Response.json({ incidents, offset, more: false, limit: 25 }),
		)
		const poll = makeVaultCatalogPoll(incidentHolding, fetch)
		const options = {
			source: "pagerduty",
			poll: "new_incidents",
			inputs: {},
			settings: { host: "pagerduty.com" },
			cursor: null,
			nowMs: Date.parse("2026-12-07T12:00:00.500Z"),
		}
		const initial = await poll("vcrd_1", options)
		expect(initial).toMatchObject({ ok: true, items: [] })
		if (!initial.ok) {
			throw new Error("Could not initialize the PagerDuty fixture poll.")
		}
		const next = {
			...options,
			cursor: initial.cursor,
			nowMs: Date.parse("2026-12-07T12:00:10.700Z"),
		}
		incidents = [existing, created, boundary]
		expect(await poll("vcrd_1", next)).toMatchObject({
			ok: true,
			items: [{ id: created.id, occurredAt: "2026-12-07T12:00:01.000Z", payload: created }],
		})
		offset = 1
		expect(await poll("vcrd_1", next)).toMatchObject({ ok: false })
		expect(await poll("vcrd_1", { ...next, settings: { host: "eu.pagerduty.com" } })).toMatchObject(
			{ ok: false },
		)

		expect(sent).toHaveLength(3)
		for (const outbound of sent) {
			const target = new URL(outbound.url)
			expect(target.origin + target.pathname).toBe(endpoint)
			expect(outbound.method).toBe("GET")
			expect(outbound.redirect).toBe("manual")
			expect(outbound.headers.get("accept")).toBe("application/vnd.pagerduty+json;version=2")
			expect(outbound.headers.get("authorization")).toBe(`Token token=${TOKEN}`)
			expect(outbound.headers.has(CREDENTIAL_HEADER)).toBe(false)
		}
		const fixedQuery = {
			sort_by: "created_at:asc,incident_number:asc",
			time_zone: "UTC",
			limit: "25",
			since: "2026-12-07T11:59:59.000Z",
			offset: "0",
		}
		expect(sent.map((outbound) => Object.fromEntries(new URL(outbound.url).searchParams))).toEqual([
			{ ...fixedQuery, until: "2026-12-07T12:00:00.000Z" },
			{ ...fixedQuery, until: "2026-12-07T12:00:10.000Z" },
			{ ...fixedQuery, until: "2026-12-07T12:00:10.000Z" },
		])
	})
})
