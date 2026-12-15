import { describe, expect, it } from "@effect/vitest"
import { MAX_CUSTOM_TOOL_RESULT_LENGTH } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import { callToolUrl } from "../src/Connection/ToolUrlCall.ts"
import type { ToolUrlCall } from "../src/Connection/ToolUrlCall.ts"
import { toolUrlRequest } from "../src/Harness/ToolUrlRequest.ts"

interface Sent {
	readonly address: string
	readonly method: string | undefined
	readonly headers: Record<string, string>
	readonly body: unknown
}

const CALL: ToolUrlCall = {
	url: "https://tools.example.com/lookup",
	vault_id: null,
	credential_id: null,
	body: '{"name":"lookup_order","input":{"order":7}}',
	idempotency_key: "key-1",
	caller: {
		audience: "https://tools.example.com/lookup",
		workspace_id: "wrkspc_1",
		agent_id: "agent_1",
		session_id: "sesn_1",
		tool_use_id: "call_1",
	},
}

const run = (
	call: ToolUrlCall,
	answer: (address: string, hop: number) => Response,
	options: { readonly token?: string | null; readonly vault?: unknown } = {},
) => {
	const sent: Array<Sent> = []
	const signed: Array<unknown> = []
	const vaultCalls: Array<ReadonlyArray<unknown>> = []
	return Effect.map(
		callToolUrl(call, {
			network: async (input, init) => {
				const address = String(input)
				sent.push({
					address,
					method: init?.method,
					headers: Object.fromEntries(new Headers(init?.headers)),
					body: init?.body,
				})
				return answer(address, sent.length - 1)
			},
			allowLoopback: false,
			sign: (claims) =>
				Effect.sync(() => {
					signed.push(claims)
					return options.token === undefined ? "signed-token" : options.token
				}),
			vaultCall: (...args) =>
				Effect.sync(() => {
					vaultCalls.push(args)
					return (options.vault ?? null) as never
				}),
		}),
		(answer) => ({ answer, sent, signed, vaultCalls }),
	)
}

describe("custom tools that call a URL", () => {
	it.effect("posts the call once, signed and keyed, and returns the answer as the result", () =>
		Effect.gen(function* () {
			const { answer, sent, signed } = yield* run(
				CALL,
				() =>
					new Response('{"status":"shipped"}', { headers: { "content-type": "application/json" } }),
			)
			expect(answer).toEqual({ text: '{"status":"shipped"}', is_error: false })
			expect(signed).toEqual([CALL.caller])
			expect(sent).toHaveLength(1)
			expect(sent[0]?.address).toBe(CALL.url)
			expect(sent[0]?.method).toBe("POST")
			expect(sent[0]?.body).toBe(CALL.body)
			expect(sent[0]?.headers["content-type"]).toBe("application/json")
			expect(sent[0]?.headers["idempotency-key"]).toBe("key-1")
			expect(sent[0]?.headers["x-checkfu-caller"]).toBe("signed-token")
		}),
	)

	it.effect("takes 202 as the URL accepting the call to answer later", () =>
		Effect.gen(function* () {
			const { answer } = yield* run(CALL, () => new Response(null, { status: 202 }))
			expect(answer).toEqual({ text: "", is_error: false, accepted: true })
		}),
	)

	it.effect("answers a status outside 2xx as a tool error that names the status", () =>
		Effect.gen(function* () {
			const { answer } = yield* run(CALL, () => new Response("order not found", { status: 404 }))
			expect(answer.is_error).toBe(true)
			expect(answer.text).toBe("The tool's URL answered 404.\n\norder not found")
		}),
	)

	it.effect("refuses a private address without sending anything", () =>
		Effect.gen(function* () {
			const { answer, sent } = yield* run(
				{ ...CALL, url: "https://10.0.0.8/lookup" },
				() => new Response("unreachable"),
			)
			expect(sent).toEqual([])
			expect(answer).toEqual({
				text: "The tool's URL needs a public HTTPS address.",
				is_error: true,
			})
		}),
	)

	it.effect("checks the destination of every redirect", () =>
		Effect.gen(function* () {
			const { answer, sent } = yield* run(CALL, (_address, hop) =>
				hop === 0
					? new Response(null, {
							status: 307,
							headers: { location: "https://tools.example.com/v2/lookup" },
						})
					: new Response(null, { status: 307, headers: { location: "https://127.0.0.1/admin" } }),
			)
			expect(sent.map((request) => request.address)).toEqual([
				CALL.url,
				"https://tools.example.com/v2/lookup",
			])
			expect(answer.is_error).toBe(true)
			expect(answer.text).toBe(
				"The tool's URL redirected to https://127.0.0.1. The tool's URL needs a public HTTPS address.",
			)
		}),
	)

	it.effect("refuses an answer longer than a tool result can hold", () =>
		Effect.gen(function* () {
			const { answer } = yield* run(
				CALL,
				() => new Response("x".repeat(MAX_CUSTOM_TOOL_RESULT_LENGTH + 1)),
			)
			expect(answer.is_error).toBe(true)
			expect(answer.text).toContain(`more than ${MAX_CUSTOM_TOOL_RESULT_LENGTH} characters`)
		}),
	)

	it.effect("sends nothing when the call cannot be signed", () =>
		Effect.gen(function* () {
			const { answer, sent } = yield* run(CALL, () => new Response("ok"), { token: null })
			expect(sent).toEqual([])
			expect(answer.is_error).toBe(true)
		}),
	)

	it.effect("sends through the vault that holds the URL's credential", () =>
		Effect.gen(function* () {
			const { answer, sent, vaultCalls } = yield* run(
				{ ...CALL, vault_id: "vlt_1", credential_id: "vcrd_1" },
				() => new Response("not this way"),
				{
					vault: {
						ok: true,
						status: 200,
						content_type: "text/plain",
						location: null,
						body: "done",
					},
				},
			)
			expect(sent).toEqual([])
			expect(answer).toEqual({ text: "done", is_error: false })
			expect(vaultCalls).toHaveLength(1)
			const [vaultId, credentialId, request] = vaultCalls[0] ?? []
			expect([vaultId, credentialId]).toEqual(["vlt_1", "vcrd_1"])
			expect(request).toMatchObject({
				method: "POST",
				url: CALL.url,
				body: CALL.body,
				headers: [
					["content-type", "application/json"],
					["idempotency-key", "key-1"],
					["x-checkfu-caller", "signed-token"],
				],
			})
		}),
	)
})

describe("the request for a custom tool's URL", () => {
	const context = {
		urls: new Map([["lookup_order", "https://tools.example.com/lookup"]]),
		workspace_id: "wrkspc_1",
		agent_id: "agent_1",
		vault_ids: ["vlt_1", "vlt_2"],
	}
	const call = { tool_use_id: "call_1", name: "lookup_order", input: { order: 7 } }
	const scoped = (credential_id: string, targets: ReadonlyArray<string>) => ({
		credential_id,
		match: "prefix" as const,
		targets,
	})

	it("names the call, the session and the agent, and binds the one credential that covers the URL", () => {
		const request = toolUrlRequest({
			session_id: "sesn_1",
			context,
			call,
			url: "https://tools.example.com/lookup",
			vaults: [
				{
					id: "vlt_1",
					credentials: [],
					scoped: [scoped("vcrd_other", ["https://other.example.com/"])],
				},
				{
					id: "vlt_2",
					credentials: [],
					scoped: [scoped("vcrd_1", ["https://tools.example.com/"])],
				},
			],
			idempotency_key: "key-1",
		})
		expect(request).toMatchObject({
			url: "https://tools.example.com/lookup",
			vault_id: "vlt_2",
			credential_id: "vcrd_1",
			idempotency_key: "key-1",
			caller: { audience: "https://tools.example.com/lookup", tool_use_id: "call_1" },
		})
		expect("payload" in request ? request.payload : null).toMatchObject({
			type: "agent.custom_tool_use",
			name: "lookup_order",
			input: { order: 7 },
			session_id: "sesn_1",
			agent_id: "agent_1",
		})
	})

	it("sends nothing when two credentials cover the URL", () => {
		const request = toolUrlRequest({
			session_id: "sesn_1",
			context,
			call,
			url: "https://tools.example.com/lookup",
			vaults: [
				{
					id: "vlt_1",
					credentials: [],
					scoped: [scoped("vcrd_1", ["https://tools.example.com/"])],
				},
				{
					id: "vlt_2",
					credentials: [],
					scoped: [scoped("vcrd_2", ["https://tools.example.com/"])],
				},
			],
			idempotency_key: "key-1",
		})
		expect("refused" in request ? request.refused : "").toContain("More than one credential")
	})
})
