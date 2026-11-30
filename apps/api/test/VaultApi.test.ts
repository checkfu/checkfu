import { describe, expect, it } from "@effect/vitest"
import type { CredentialAuth } from "@checkfu/sdk/Schemas"
import { makeVaultApi } from "../src/Connection/VaultApi.ts"
import { makeVaultMcp } from "../src/Connection/VaultMcp.ts"
import type { HeldSecret } from "../src/Connection/SecretCustody.ts"
import { MAX_API_RESPONSE_BYTES, outcomeOf } from "../src/OpenApi/OpenApiCall.ts"
import type { ApiRequest } from "../src/OpenApi/OpenApiCall.ts"
import { CREDENTIAL_HEADER } from "../src/Workspace/MachineCredentials.ts"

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

const recording = (answer: () => Response = () => Response.json({ ok: true })) => {
	const sent: Array<Request> = []
	return {
		sent,
		fetch: (async (input: RequestInfo | URL) => {
			sent.push(input as Request)
			return answer()
		}) as typeof fetch,
	}
}

const request = (url: string, extra: Partial<ApiRequest> = {}): ApiRequest => ({
	method: "GET",
	url,
	headers: [["accept", "application/json"]],
	...extra,
})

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

	it("fails closed on an answer too large to return, naming how to ask for less", async () => {
		const { fetch } = recording(() => new Response("x".repeat(MAX_API_RESPONSE_BYTES + 1)))
		const call = makeVaultApi(holding, fetch)
		const answer = await call("vcrd_1", request("https://api.example.com/v1/all"))
		expect(answer).toMatchObject({ ok: false })
		expect(JSON.stringify(answer)).toContain("Ask for less")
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

describe("an API answer given to the model", () => {
	const operation = {
		name: "getItem",
		description: "",
		method: "get" as const,
		path: "/items/{id}",
		parameters: [],
		input_schema: { type: "object" },
		output_schema: { type: "object" },
	}

	it("carries the status and body, as an error when the status is one", () => {
		expect(
			outcomeOf(operation, {
				ok: true,
				status: 404,
				content_type: "application/json",
				location: null,
				body: '{"error":"gone"}',
			}),
		).toEqual({
			ok: true,
			content: [
				{ type: "text", text: 'HTTP 404\ncontent-type: application/json\n\n{"error":"gone"}' },
			],
			isError: true,
		})
	})

	it("gives structured output for a JSON object when the operation declares one", () => {
		expect(
			outcomeOf(operation, {
				ok: true,
				status: 200,
				content_type: "application/json",
				location: null,
				body: '{"id":"1"}',
			}),
		).toMatchObject({ ok: true, structuredContent: { id: "1" }, isError: false })
	})
})
