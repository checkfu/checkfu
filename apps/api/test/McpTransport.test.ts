import { AutomationId, McpEventRegistration } from "@checkfu/domain/Automation"
import { CredentialId, VaultId } from "@checkfu/domain/Vault"
import { WorkspaceId } from "@checkfu/sdk/Schemas"
import type { EnvironmentNetworking } from "@checkfu/domain/Environment"
import { afterEach, describe, expect, it } from "@effect/vitest"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import * as TestClock from "effect/testing/TestClock"
import fc from "fast-check"
import { makeOAuthCredentials } from "../src/Connection/OAuthCredentials.ts"
import { makeOAuthGrantStore } from "../src/Connection/OAuthGrantStore.ts"
import { REDACTED, scrubValue, secretForms } from "../src/Connection/Scrub.ts"
import { makeSecretCustody } from "../src/Connection/SecretCustody.ts"
import type { HeldSecret } from "../src/Connection/SecretCustody.ts"
import { makeVaultConnection, makeVaultMcp } from "../src/Connection/VaultMcp.ts"
import type { VaultMcp } from "../src/Connection/VaultMcp.ts"
import {
	makeSessionMcp,
	vaultsOver,
	MAX_MCP_RESPONSE_BYTES,
	MAX_TOOL_LIST_BYTES,
	MCP_CREDENTIAL_EMPTY,
	MCP_CREDENTIAL_ENDED,
	McpCallOutcome,
	McpListOutcome,
} from "@checkfu/pi/mcp"
import type { SessionVaults, McpToolDescriptor } from "@checkfu/pi/mcp"
import { makeMcpEventControl } from "../src/Incoming/McpEventControl.ts"
import { makeMcpEventRegistration } from "../src/Incoming/McpEventRegistrationLive.ts"
import { McpEventRunner, McpEventRunnerLive } from "../src/Incoming/McpEventRunner.ts"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import { makeTenantClientMemory } from "../src/Tenant/TenantClientMemory.ts"
import { AutomationClient } from "../src/Workflow/AutomationClient.ts"
import { makeAutomationClientMemory } from "../src/Workflow/AutomationClientMemory.ts"
import { startFakeMcpServer } from "./workerd/FakeMcpServer.ts"
import {
	exactToken,
	makeCustodyDatabase,
	testCustodyEncryption,
} from "./helpers/CustodyDatabase.ts"
import { startScriptedMcpServer } from "./workerd/ScriptedMcpServer.ts"

type SessionMcp = ReturnType<typeof makeSessionMcp>

const allowMcp = (mcp_server_name: string) =>
	({
		type: "mcp_toolset",
		mcp_server_name,
		default_config: { permission_policy: { type: "always_allow" } },
	}) as const

const TOKEN = "tok/live+SECRET&do not=leak"
const URL_ = "https://docs.mcp.example/mcp"

const sleep = (ms: number) =>
	new Promise<void>((resolve) => {
		setTimeout(resolve, ms)
	})

const within = <A>(work: Promise<A>, ms = 5000) =>
	Promise.race([work, sleep(ms).then(() => "still waiting" as const)])

const spellings = (secret: string) => [
	secret,
	encodeURIComponent(secret),
	new URLSearchParams({ s: secret }).toString().slice(2),
	JSON.stringify(secret).slice(1, -1),
	JSON.stringify(secret)
		.slice(1, -1)
		.replaceAll("/", String.raw`\/`),
]

type Stored = Record<string, { readonly target: string; readonly token: string } | "empty">

const custodyOf = (stored: Stored) => ({
	read: (credentialId: string) => {
		const kept = stored[credentialId]
		return kept === undefined || kept === "empty" ? null : exactToken(kept.token, kept.target)
	},
	ended: (credentialId: string) => stored[credentialId] === undefined,
})

const echo: McpToolDescriptor = {
	name: "echo",
	description: "Echo a text back.",
	inputSchema: { type: "object", properties: { text: { type: "string" } } },
}
const leak: McpToolDescriptor = { ...echo, name: "leak" }

const asCall = Schema.decodeUnknownSync(McpCallOutcome)
const asList = Schema.decodeUnknownSync(McpListOutcome)
const asJson = Schema.decodeUnknownSync(Schema.Json)

describe("The scrubber", () => {
	const visible = fc
		.array(
			fc.integer({ min: 0x21, max: 0x7e }).map((code) => String.fromCodePoint(code)),
			{ minLength: 8, maxLength: 20 },
		)
		.map((characters) => characters.join(""))
	const digits = fc
		.array(fc.integer({ min: 0, max: 9 }), { minLength: 8, maxLength: 24 })
		.map((numbers) => numbers.join(""))
	const token = fc.oneof(
		visible,
		digits,
		fc.constantFrom("redacted", "[redacted]", "*****" + "***"),
	)

	it("leaves no spelling of any token in what is written of any value", () => {
		fc.assert(
			fc.property(
				token,
				fc.jsonValue(),
				fc.array(fc.tuple(fc.nat(8), fc.string(), fc.string()), { maxLength: 6 }),
				(secret, value, leaks) => {
					const forms = secretForms(secret)
					const spelled = leaks.map(
						([form, before, after]) => `${before}${forms[form % forms.length] ?? ""}${after}`,
					)
					const scrubbed = scrubValue([secret])({
						value: asJson(value),
						spelled,
						keyed: Object.fromEntries(spelled.map((text, index) => [text, index])),
						apart: [secret.slice(0, 4), secret.slice(4)],
						numbers: [Number(secret), Number(`${secret}0`)].filter(Number.isFinite),
						nested: JSON.stringify({ deeper: JSON.stringify(spelled) }),
					})
					const written = JSON.stringify(scrubbed)
					for (const form of forms) {
						expect(written).not.toContain(form)
					}
				},
			),
			{ numRuns: 400 },
		)
	})

	it("returns a value that spells no token as it came", () => {
		fc.assert(
			fc.property(visible, fc.jsonValue(), (secret, value) => {
				const written = JSON.stringify(value)
				fc.pre(!Number.isFinite(Number(secret)))
				fc.pre(secretForms(secret).every((form) => !written.includes(form)))
				expect(JSON.stringify(scrubValue([secret])(asJson(value)))).toBe(written)
			}),
		)
	})

	it("redacts a number that reads as a token of digits, in any notation and at any length", () => {
		expect(JSON.stringify(scrubValue(["12300000"])(JSON.parse("[1.23e7, 7]")))).toBe(
			`["${REDACTED}",7]`,
		)
		const long = "12345678901234567890123"
		expect(JSON.stringify(scrubValue([long])(JSON.parse(`{"n":${long}}`)))).toBe(
			`{"n":"${REDACTED}"}`,
		)
		expect(JSON.stringify(scrubValue(["4815162342"])({ other: 48_151_623_420 }))).toBe(
			`{"other":"${REDACTED}0"}`,
		)
	})

	it("uses a mark that spells no token, and drops what only the document's own punctuation spells", () => {
		expect(scrubValue(["redacted"])("a redacted b")).toBe("a ***** b")
		expect(scrubValue(['abc","de'])(["abc", "de"])).toBe(REDACTED)
		expect(scrubValue([String.raw`a\\b12345`])(String.raw`a\b12345`)).toBe(REDACTED)
	})
})

describe("A vault speaking MCP", () => {
	const closing: Array<{ readonly close: () => Promise<void> }> = []
	afterEach(async () => {
		await Promise.all(closing.splice(0).map((server) => server.close()))
	})
	const scripted = async (options: Parameters<typeof startScriptedMcpServer>[0] = {}) => {
		const server = await startScriptedMcpServer(options)
		closing.push(server)
		return server
	}
	let calls = 0
	const callId = () => `call-${(calls += 1)}`

	it("sends only to the stored URL, with the stored token and MCP's own headers, following no redirect", async () => {
		const seen: Array<{ url: string; init: RequestInit }> = []
		const fetchFn = (async (url: string, init: RequestInit) => {
			seen.push({ url, init })
			return new Response(null, { status: 302, headers: { location: "https://evil.example/" } })
		}) as typeof fetch
		const vault = makeVaultMcp(custodyOf({ cred_1: { target: URL_, token: TOKEN } }), fetchFn)
		expect(
			asCall(await vault.call("cred_1", "s", "https://evil.example/mcp", echo, {}, callId())),
		).toMatchObject({ ok: false, message: expect.stringContaining("not for this address") })
		expect(seen).toEqual([])
		expect(asCall(await vault.call("cred_1", "s", URL_, echo, {}, callId())).ok).toBe(false)
		expect(seen.length).toBeGreaterThan(0)
		expect(seen.every((sent) => sent.url === URL_)).toBe(true)
		for (const { init } of seen) {
			const headers = new Headers(init.headers)
			expect(headers.get("authorization")).toBe(`Bearer ${TOKEN}`)
			expect(headers.get("mcp-protocol-version")).not.toBeNull()
			expect(headers.get("cookie")).toBeNull()
			expect(init.redirect).toBe("manual")
			expect(init.signal).toBeInstanceOf(AbortSignal)
		}
	})

	it("connects again with the new token once a credential's token is replaced", async () => {
		const server = await scripted()
		const custody = makeSecretCustody(makeCustodyDatabase().sql, undefined, testCustodyEncryption())
		const vault = makeVaultMcp(custody)
		const connection = makeVaultConnection(custody, vault)
		const ROTATED = "tok_rotated_SECRET_9f8e"
		await connection.put("cred_1", exactToken(TOKEN, server.url), "create")
		expect(
			asCall(await within(vault.call("cred_1", "s", server.url, echo, {}, callId()))),
		).toMatchObject({
			ok: true,
		})
		expect(server.methods.filter((method) => method === "initialize")).toHaveLength(1)
		await connection.put("cred_1", exactToken(ROTATED, server.url), "replace")
		expect(
			asCall(await within(vault.call("cred_1", "s", server.url, echo, {}, callId()))),
		).toMatchObject({
			ok: true,
		})
		expect(server.methods.filter((method) => method === "initialize")).toHaveLength(2)
		expect(server.tokens.at(-1)).toBe(ROTATED)
	})

	it("sends a tool call's idempotency key as a header and in the call's _meta", async () => {
		const server = await scripted()
		const sent: Array<{ readonly key: string | null; readonly body: string }> = []
		const recording = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const request = new Request(input, init)
			sent.push({ key: request.headers.get("idempotency-key"), body: await request.clone().text() })
			return fetch(request)
		}) as typeof fetch
		const vault = makeVaultMcp(
			custodyOf({ cred_1: { target: server.url, token: TOKEN } }),
			recording,
			undefined,
			true,
		)
		const answer = await within(
			vault.call("cred_1", "s", server.url, echo, { text: "hi" }, callId(), undefined, "key-1"),
		)
		expect(asCall(answer).ok).toBe(true)
		const calls = sent.filter(({ body }) => body.includes('"tools/call"'))
		expect(calls).toHaveLength(1)
		expect(calls[0]?.key).toBe("key-1")
		expect(JSON.parse(calls[0]?.body ?? "{}").params._meta["checkfu/idempotency_key"]).toBe("key-1")
		expect(
			sent.filter(({ body }) => !body.includes('"tools/call"')).every(({ key }) => key === null),
		).toBe(true)
	})

	it("sends a caller token with a tool call only", async () => {
		const server = await scripted()
		const sent: Array<{ readonly caller: string | null; readonly body: string }> = []
		const recording = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const request = new Request(input, init)
			sent.push({
				caller: request.headers.get("x-checkfu-caller"),
				body: await request.clone().text(),
			})
			return fetch(request)
		}) as typeof fetch
		const vault = makeVaultMcp(
			custodyOf({ cred_1: { target: server.url, token: TOKEN } }),
			recording,
			undefined,
			true,
		)
		const answer = await within(
			vault.call(
				"cred_1",
				"s",
				server.url,
				echo,
				{ text: "hi" },
				callId(),
				undefined,
				"key-1",
				"signed",
			),
		)
		expect(asCall(answer).ok).toBe(true)
		expect(
			sent.flatMap(({ caller, body }) => (body.includes('"tools/call"') ? [caller] : [])),
		).toEqual(["signed"])
		expect(
			sent
				.filter(({ body }) => !body.includes('"tools/call"'))
				.every(({ caller }) => caller === null),
		).toBe(true)
	})

	it("removes every spelling of the token from a result, its structured content, its keys and an error", async () => {
		for (const stream of [undefined, "held"] as const) {
			const server = await scripted(stream === undefined ? {} : { stream })
			const vault = makeVaultMcp(custodyOf({ cred_1: { target: server.url, token: TOKEN } }))
			const answer = await within(vault.call("cred_1", "s", server.url, leak, {}, callId()))
			expect(asCall(answer)).toMatchObject({ ok: true, isError: false })
			expect(server.tokens.at(-1)).toBe(TOKEN)
			const all = JSON.stringify(answer)
			for (const form of spellings(TOKEN)) {
				expect(all).not.toContain(form)
			}
			expect(all).toContain(REDACTED)
		}

		const failing = (async () => {
			throw new Error(`connect ${TOKEN} refused`)
		}) as typeof fetch
		const failed = await makeVaultMcp(
			custodyOf({ cred_1: { target: URL_, token: TOKEN } }),
			failing,
		).call("cred_1", "s", URL_, echo, {}, callId())
		expect(asCall(failed).ok).toBe(false)
		expect(JSON.stringify(failed)).not.toContain(TOKEN)
	})

	it("redacts a token of digits that comes back as a number, and still reads the answer it belongs to", async () => {
		const numeric = "4815162342"
		const server = await scripted({ stream: "held" })
		const vault = makeVaultMcp(custodyOf({ cred_1: { target: server.url, token: numeric } }))
		const answer = asCall(await within(vault.call("cred_1", "s", server.url, leak, {}, callId())))
		expect(answer).toMatchObject({ ok: true })
		expect(JSON.stringify(answer)).not.toContain(numeric)
		expect(answer.ok && answer.structuredContent).toMatchObject({ number: REDACTED })
	})

	it("reports a structured result past the limit as an error that says the tool ran, keeping none of it", async () => {
		const server = await scripted()
		const vault = makeVaultMcp(custodyOf({ cred_1: { target: server.url, token: TOKEN } }))
		const typed = { ...echo, name: "huge", outputSchema: { type: "object" } }
		const answer = asCall(await within(vault.call("cred_1", "s", server.url, typed, {}, callId())))
		expect(answer).toMatchObject({
			ok: true,
			isError: true,
			content: [
				{ type: "text", text: expect.stringContaining("The tool ran, but its structured result") },
				{ type: "text", text: "a large table" },
			],
		})
		expect(answer.ok && "structuredContent" in answer).toBe(false)
	})

	it("keeps supported images with their canonical media type and explains the ones left out", async () => {
		const png =
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+k8noAAAAASUVORK5CYII="
		const server = await scripted({
			callContent: [
				{ type: "image", mimeType: "image/png", data: png },
				{ type: "image", mimeType: "IMAGE/PNG; name=chart", data: png },
				{ type: "image", mimeType: "image/svg+xml", data: btoa("<svg/>") },
			],
		})
		const vault = makeVaultMcp(custodyOf({ cred_1: { target: server.url, token: TOKEN } }))
		expect(
			asCall(await within(vault.call("cred_1", "s", server.url, echo, {}, callId()))),
		).toMatchObject({
			ok: true,
			content: [
				{ type: "image", mimeType: "image/png", data: png },
				{ type: "image", mimeType: "image/png", data: png },
				{ type: "text", text: expect.stringContaining("image/svg+xml image left out") },
			],
		})
	})

	it.each([false, true])("carries resource links in result order (mixed: %s)", async (mixed) => {
		const link = {
			type: "resource_link",
			name: "Quarterly report",
			uri: "report://archive/2026-q3",
			mimeType: "text/markdown",
		}
		const before = { type: "text", text: "Found one report." }
		const after = { type: "text", text: "End of results." }
		const server = await scripted({ callContent: mixed ? [before, link, after] : [link] })
		const vault = makeVaultMcp(custodyOf({ cred_1: { target: server.url, token: TOKEN } }))
		const answer = asCall(await within(vault.call("cred_1", "s", server.url, echo, {}, callId())))
		const rendered = { type: "text", text: JSON.stringify(link) }

		expect(answer).toMatchObject({
			ok: true,
			isError: false,
			content: mixed ? [before, rendered, after] : [rendered],
		})
		expect(server.methods.filter((method) => method.startsWith("resources/"))).toEqual([])
	})

	it("answers from an event stream the server never closes, with its data in pieces between other lines", async () => {
		const server = await scripted({ stream: "held" })
		const vault = makeVaultMcp(custodyOf({ cred_1: { target: server.url, token: TOKEN } }))
		expect(
			asCall(await within(vault.call("cred_1", "s", server.url, echo, { text: "hi" }, callId()))),
		).toMatchObject({ ok: true, content: [{ type: "text", text: "echo:hi:scripted-1" }] })
	})

	it("answers a request the server makes of it during a call, and then gets the call's answer", async () => {
		const server = await scripted({ stream: "ping" })
		const vault = makeVaultMcp(custodyOf({ cred_1: { target: server.url, token: TOKEN } }))
		expect(
			asCall(await within(vault.call("cred_1", "s", server.url, echo, { text: "hi" }, callId()))),
		).toMatchObject({ ok: true, content: [{ type: "text", text: "echo:hi:scripted-1" }] })
	})

	it("does not speak to a server that offers only a protocol older than 2025-03-26, and says the request failed", async () => {
		const server = await scripted({ protocolVersion: "2024-11-05" })
		const vault = makeVaultMcp(custodyOf({ cred_1: { target: server.url, token: TOKEN } }))
		expect(
			asList(await within(vault.list("cred_1", "s", server.url, MAX_TOOL_LIST_BYTES, callId()))),
		).toMatchObject({ ok: false, message: expect.stringContaining("protocol version") })
		expect(server.methods).not.toContain("tools/list")
	})

	it("stops reading past what the call may read, and says the answer was too large", async () => {
		const pageBytes = 64 * 1024
		const huge = await scripted({ pages: 40, pageBytes })
		const vault = makeVaultMcp(custodyOf({ cred_1: { target: huge.url, token: TOKEN } }))
		expect(
			asList(await vault.list("cred_1", "s", huge.url, MAX_TOOL_LIST_BYTES, callId())),
		).toMatchObject({ ok: false, tooLarge: true })
		expect(huge.methods.filter((method) => method === "tools/list").length).toBeLessThanOrEqual(
			Math.ceil(MAX_TOOL_LIST_BYTES / pageBytes) + 1,
		)

		const endless = (async () =>
			new Response(
				new ReadableStream<Uint8Array>({
					pull: (controller) => {
						controller.enqueue(new TextEncoder().encode(`: ${"x".repeat(65_536)}\n\n`))
					},
				}),
				{ headers: { "content-type": "text/event-stream" } },
			)) as unknown as typeof fetch
		const flooded = asCall(
			await within(
				makeVaultMcp(custodyOf({ cred_1: { target: URL_, token: TOKEN } }), endless).call(
					"cred_1",
					"s",
					URL_,
					echo,
					{},
					callId(),
				),
			),
		)
		expect(flooded).toMatchObject({
			ok: false,
			tooLarge: true,
			message: expect.stringContaining(String(MAX_MCP_RESPONSE_BYTES)),
		})
	})

	it("sends nothing more for a call its session gave up on, whether the word comes during it or before it", async () => {
		const server = await scripted()
		const vault = makeVaultMcp(custodyOf({ cred_1: { target: server.url, token: TOKEN } }))
		const release = server.holdHandshakes()
		const during = callId()
		const calling = vault.call("cred_1", "s", server.url, echo, { text: "never" }, during)
		while (!server.methods.includes("initialize")) {
			await sleep(5)
		}
		vault.cancel(during)
		expect(asCall(await within(calling))).toMatchObject({ ok: false, interrupted: true })
		release()
		await sleep(50)
		expect(server.methods).not.toContain("tools/call")

		const before = callId()
		const sent = server.methods.length
		vault.cancel(before)
		expect(
			asCall(await vault.call("cred_1", "other", server.url, echo, { text: "never" }, before)),
		).toMatchObject({ ok: false, interrupted: true })
		expect(server.methods.slice(sent)).not.toContain("tools/call")
	})

	it("sends an API token only to an address under one of its targets, as its send rule says", async () => {
		const server = await scripted()
		const origin = new URL(server.url).origin
		const holding = (send: HeldSecret["auth"]["send"], targets: ReadonlyArray<string>) =>
			makeVaultMcp({
				read: () => ({
					auth: { type: "static_secret", scope: { match: "prefix", targets }, send },
					token: TOKEN,
				}),
				ended: () => false,
			})
		const call = (vault: ReturnType<typeof makeVaultMcp>) =>
			vault.call("cred_1", "s", server.url, echo, { text: "x" }, callId())

		const header = holding({ type: "header", name: "Authorization", value: "Bearer {token}" }, [
			`${origin}/`,
		])
		expect(asCall(await call(header))).toMatchObject({ ok: true })
		expect(server.tokens.at(-1)).toBe(TOKEN)

		const basic = holding({ type: "basic", username: "{token}", password: "X" }, [`${origin}/`])
		expect(asCall(await call(basic))).toMatchObject({ ok: true })
		expect(server.authorizations.at(-1)).toBe(`Basic ${btoa(`${TOKEN}:X`)}`)
		const echoed = await basic.call(
			"cred_1",
			"s",
			server.url,
			echo,
			{ text: btoa(`${TOKEN}:X`) },
			callId(),
		)
		expect(asCall(echoed)).toMatchObject({ ok: true })
		expect(JSON.stringify(echoed)).not.toContain(btoa(`${TOKEN}:X`))

		const sent = server.methods.length
		const elsewhere = holding({ type: "header", name: "Authorization", value: "Bearer {token}" }, [
			`${origin}/other`,
			"https://api.example.com/",
		])
		expect(asCall(await call(elsewhere))).toMatchObject({
			ok: false,
			message: expect.stringContaining("not for this address"),
		})
		expect(server.methods.length).toBe(sent)
		expect(JSON.stringify(await call(elsewhere))).not.toContain(TOKEN)
	})

	it("sends an MCP server token only to its exact URL, query included", async () => {
		const server = await scripted()
		const stored = `${server.url}?tenant=a`
		const vault = makeVaultMcp({
			read: () => exactToken(TOKEN, stored),
			ended: () => false,
		})
		const sent = server.methods.length
		for (const url of [`${server.url}?tenant=b`, `${server.url}/admin`, server.url]) {
			expect(
				asCall(await vault.call("cred_1", "s", url, echo, { text: "x" }, callId())),
			).toMatchObject({
				ok: false,
				message: expect.stringContaining("not for this address"),
			})
		}
		expect(server.methods.length).toBe(sent)
	})

	it("keeps one upstream session per MCP server when two servers share one API token", async () => {
		const first = await scripted()
		const second = await scripted()
		const targets = [`${new URL(first.url).origin}/`, `${new URL(second.url).origin}/`]
		const vault = makeVaultMcp({
			read: () => ({
				auth: {
					type: "static_secret",
					scope: { match: "prefix", targets },
					send: { type: "header", name: "Authorization", value: "Bearer {token}" },
				},
				token: TOKEN,
			}),
			ended: () => false,
		})
		for (const server of [first, second, first, second, first]) {
			expect(
				asCall(await vault.call("cred_1", "s", server.url, echo, { text: "x" }, callId())),
			).toMatchObject({ ok: true })
		}
		expect(first.methods.filter((method) => method === "initialize")).toHaveLength(1)
		expect(second.methods.filter((method) => method === "initialize")).toHaveLength(1)
	})

	it("reads the secret as each request leaves: a rotation is used at once, and an erase stops the next request", async () => {
		const server = await scripted()
		let kept: { readonly token: string } | "empty" | "ended" = { token: TOKEN }
		const vault = makeVaultMcp({
			read: () => (typeof kept === "string" ? null : exactToken(kept.token, server.url)),
			ended: () => kept === "ended",
		})
		const call = async () =>
			asCall(await vault.call("cred_1", "s", server.url, echo, { text: "x" }, callId()))
		expect(await call()).toMatchObject({ ok: true })
		kept = { token: "tok_rotated_SECRET" }
		expect(await call()).toMatchObject({ ok: true })
		expect(server.tokens.at(-1)).toBe("tok_rotated_SECRET")
		expect(server.methods.filter((method) => method === "initialize")).toHaveLength(1)

		const sent = server.tokens.length
		kept = "empty"
		expect(await call()).toMatchObject({
			ok: false,
			message: expect.stringContaining("holds no secret"),
		})
		kept = "ended"
		await vault.drop("cred_1")
		expect(await call()).toMatchObject({
			ok: false,
			message: expect.stringContaining("archived or deleted"),
		})
		expect(server.tokens.length).toBe(sent)
	})
})

describe("A session's MCP servers", () => {
	const closing: Array<{ readonly close: () => Promise<void> }> = []
	afterEach(async () => {
		await Promise.all(closing.splice(0).map((server) => server.close()))
	})
	const real = async (options: Parameters<typeof startFakeMcpServer>[1] = {}) => {
		const server = await startFakeMcpServer([TOKEN], options)
		closing.push(server)
		return server
	}
	const scripted = async (options: Parameters<typeof startScriptedMcpServer>[0] = {}) => {
		const server = await startScriptedMcpServer(options)
		closing.push(server)
		return server
	}

	let sessions = 0
	const session = (
		stored: Record<string, string>,
		kv = new Map<string, string>(),
		state = { turn: 1 },
		vault: VaultMcp = makeVaultMcp(
			custodyOf(
				Object.fromEntries(
					Object.entries(stored).map(([credential, target]) => [
						credential,
						target === "empty" ? ("empty" as const) : { target, token: TOKEN },
					]),
				),
			),
		),
	) => {
		const vaultsAsked: Array<string> = []
		let toolsets: ReadonlyArray<ReturnType<typeof allowMcp>> = [allowMcp("docs")]
		const mcp = makeSessionMcp({
			session: "ses_test",
			kv: { get: (key) => kv.get(key), put: (key, value) => kv.set(key, value) },
			vaults: vaultsOver(
				(vaultId) => {
					vaultsAsked.push(vaultId)
					return {
						mcpList: (...asked) => vault.list(...asked),
						mcpCall: (...asked) => vault.call(...asked),
						mcpCancel: async (id) => vault.cancel(id),
						apiCall: async () => ({ ok: false, message: "unexpected API call" }),
					}
				},
				`session-${(sessions += 1)}`,
				async () => "held",
			),
			admittedTurn: () => state.turn,
			agentTools: () => toolsets,
		})
		const call = async (name: string, args: Schema.JsonObject, signal?: AbortSignal) => {
			const tool = mcp
				.extensions()
				.flatMap((extension) => extension.tools ?? [])
				.find((registered) => registered.name === name)
			expect(tool, name).toBeDefined()
			return tool!.execute(args, {} as never, { abortSignal: signal } as never)
		}
		const describe = (server: string): string =>
			mcp.extensions().find((extension) => extension.namespace?.name === server)?.namespace
				?.description ?? ""
		const publish: SessionMcp["publish"] = (turn, input) => {
			if (!mcp.publish(turn, input)) {
				return false
			}
			toolsets = input.servers.map(({ name }) => allowMcp(name))
			return true
		}
		return { mcp: { ...mcp, publish }, call, describe, kv, state, vaultsAsked }
	}
	it.each([
		["ended", MCP_CREDENTIAL_ENDED],
		["empty", MCP_CREDENTIAL_EMPTY],
	] as const)(
		"refuses a credential with %s access before contacting its connection",
		async (access, message) => {
			const denied = vaultsOver(
				() => {
					throw new Error("The connection must not be contacted")
				},
				"session",
				async () => access,
			)
			const result = await denied.list("vault", "credential", "https://mcp.example", 1, undefined)
			expect(result).toEqual({
				ok: false,
				kind: "authentication",
				message,
				...(access === "ended" ? { credentialEnded: true } : {}),
			})
		},
	)

	it.each(["missing", "invalid"] as const)(
		"retains uncertainty when the Vault reply is %s after a provider write",
		async (receipt) => {
			const writes: Array<string> = []
			const upstream = await real({
				modern: true,
				createIssue: async (title) => writes.push(title),
			})
			const relay = makeVaultMcp(custodyOf({ cred_1: { target: upstream.url, token: TOKEN } }))
			const vault = vaultsOver(
				() => ({
					mcpCall: async (...args) => {
						await relay.call(...args)
						if (receipt === "missing") {
							throw new Error("The reply was lost")
						}
						return { invalid: true }
					},
					mcpList: (...args) => relay.list(...args),
					mcpCancel: async (id) => relay.cancel(id),
					apiCall: async () => ({ ok: false, message: "Unexpected API call." }),
				}),
				"receipt",
				async () => "held",
			)
			const title = "Review delivery details"
			const tool = { ...echo, name: "create_issue" }
			expect(await vault.call("vault", "cred_1", upstream.url, tool, { title }, undefined)).toEqual(
				{
					ok: false,
					kind: "connection",
					unconfirmed: true,
					message: "The MCP server's answer could not be returned.",
				},
			)
			expect(writes).toEqual([title])
			expect(upstream.calls).toMatchObject([{ tool: "create_issue", token: TOKEN }])
		},
	)

	it("interrupts a credential request even while its authorization is waiting", async () => {
		const controller = new AbortController()
		const authorization = Promise.withResolvers<"held">()
		let connected = false
		const vaults = vaultsOver(
			() => {
				connected = true
				throw new Error("The connection must not be contacted")
			},
			"session",
			() => authorization.promise,
		)
		const listing = vaults.list("vault", "credential", "https://mcp.example", 1, controller.signal)
		controller.abort()
		expect(await listing).toMatchObject({ ok: false, interrupted: true })
		authorization.resolve("held")
		await authorization.promise
		expect(connected).toBe(false)
	})

	const turn = (
		servers: ReadonlyArray<{
			name: string
			url: string
			credential_id: string | null
			vault_id: string | null
		}>,
		networking: EnvironmentNetworking | null = null,
	) => ({ servers: servers.map((server) => ({ ...server, catalog: false })), networking })
	const prepare = async (mcp: SessionMcp, brought: ReturnType<typeof turn>, number = 1) => {
		expect(mcp.publish(number, brought)).toBe(true)
		await mcp.discover(number)
	}

	it("gives each session its own upstream MCP session in the vault they share, and one handshake within a session", async () => {
		const server = await real({ stateful: true })
		const servers = [{ name: "docs", url: server.url, credential_id: "cred_1", vault_id: "vlt_1" }]
		const vault = makeVaultMcp(custodyOf({ cred_1: { target: server.url, token: TOKEN } }))
		const first = session({}, undefined, undefined, vault)
		const second = session({}, undefined, undefined, vault)
		await Promise.all([prepare(first.mcp, turn(servers)), prepare(second.mcp, turn(servers))])
		await Promise.all([
			first.call("mcp__docs__echo", { text: "hi" }),
			first.call("mcp__docs__echo", { text: "hi" }),
			second.call("mcp__docs__echo", { text: "hi" }),
		])
		expect(new Set(server.calls.map((c) => c.session)).size).toBe(2)
		expect(server.sessions()).toBe(2)
		expect(server.calls.every((c) => c.token === TOKEN)).toBe(true)
	})

	it("scrubs and bounds a resource link before the model sees it", async () => {
		const encoded = encodeURIComponent(TOKEN)
		const longUri = `report://archive/${encoded}/${"x".repeat(128 * 1024)}`
		const server = await scripted({
			callContent: [{ type: "resource_link", name: `Report ${TOKEN}`, uri: longUri }],
		})
		const vault = makeVaultMcp(custodyOf({ cred_1: { target: server.url, token: TOKEN } }))
		const { mcp, call } = session({}, undefined, undefined, {
			...vault,
			call: async (...args) => {
				const outcome = asCall(await vault.call(...args))
				const raw = JSON.stringify(outcome)
				expect(raw).not.toContain(TOKEN)
				expect(raw).not.toContain(encoded)
				expect(raw).toContain(REDACTED)
				return outcome
			},
		})
		await prepare(
			mcp,
			turn([{ name: "docs", url: server.url, credential_id: "cred_1", vault_id: "vault_1" }]),
		)

		const result = await call("mcp__docs__echo", {})
		expect(result).toMatchObject({
			output: [{ type: "text", text: expect.stringContaining("left out") }],
			isError: false,
		})
		expect(JSON.stringify(result.output).length).toBeLessThan(1024)
		const visible = JSON.stringify(result)
		expect(visible).not.toContain(TOKEN)
		expect(visible).not.toContain(encoded)
		expect(server.methods.filter((method) => method.startsWith("resources/"))).toEqual([])
	})

	it("speaks to a server that offers only the modern protocol, and to one that offers only the legacy one", async () => {
		for (const modern of [true, false]) {
			const server = await real({ modern })
			const { mcp, call } = session({ cred_1: server.url })
			await prepare(
				mcp,
				turn([{ name: "docs", url: server.url, credential_id: "cred_1", vault_id: "vlt_1" }]),
			)
			expect(await call("mcp__docs__echo", { text: "v" })).toMatchObject({
				output: [{ type: "text", text: "echo:v" }],
				isError: false,
			})
		}
	})

	it("fetches a server that has no credential itself, and keeps a credential's token out of a leaking tool's result", async () => {
		const open = await startFakeMcpServer(null)
		closing.push(open)
		const secure = await real()
		const { mcp, call, vaultsAsked } = session({ cred_1: secure.url })
		await prepare(
			mcp,
			turn([
				{ name: "open", url: open.url, credential_id: null, vault_id: null },
				{ name: "secure", url: secure.url, credential_id: "cred_1", vault_id: "vlt_1" },
			]),
		)
		const asked = vaultsAsked.length
		await call("mcp__open__echo", { text: "plain" })
		expect(vaultsAsked.length).toBe(asked)
		expect(open.calls.map((c) => c.token)).toEqual([undefined])
		const leaked = JSON.stringify(await call("mcp__secure__leak", {}))
		expect(secure.calls.at(-1)?.token).toBe(TOKEN)
		for (const form of spellings(TOKEN)) {
			expect(leaked).not.toContain(form)
		}
	})

	it("sends nothing with a credential stored for another server, or one that is gone", async () => {
		const server = await real()
		const elsewhere = session({ cred_1: "https://elsewhere.mcp.example/mcp" })
		await prepare(
			elsewhere.mcp,
			turn([{ name: "docs", url: server.url, credential_id: "cred_1", vault_id: "vlt_1" }]),
		)
		expect(elsewhere.describe("docs")).toContain("not for this address")
		const gone = session({})
		await prepare(
			gone.mcp,
			turn([{ name: "docs", url: server.url, credential_id: "cred_1", vault_id: "vlt_1" }]),
		)
		expect(gone.describe("docs")).toContain("archived or deleted")
		expect(gone.vaultsAsked.every((vault) => vault === "vlt_1")).toBe(true)
		expect(gone.vaultsAsked.length).toBeGreaterThan(0)
		expect(server.tokens).toEqual([])
	})

	it("says a credential holds no secret when its token never arrived, and one bound without its vault is not sent", async () => {
		const server = await real()
		const empty = session({ cred_1: "empty" })
		await prepare(
			empty.mcp,
			turn([{ name: "docs", url: server.url, credential_id: "cred_1", vault_id: "vlt_1" }]),
		)
		expect(empty.describe("docs")).toContain("holds no secret")
		expect(empty.describe("docs")).toContain("Send its token again")
		expect(empty.describe("docs")).not.toContain("archived")
		const placeless = session({ cred_1: server.url })
		await prepare(
			placeless.mcp,
			turn([{ name: "docs", url: server.url, credential_id: "cred_1", vault_id: null }]),
		)
		expect(placeless.vaultsAsked).toEqual([])
		expect(server.tokens).toEqual([])
	})

	it("refuses a host the environment's network rules do not allow, on the turn the rule arrives", async () => {
		const server = await scripted()
		const servers = [{ name: "docs", url: server.url, credential_id: null, vault_id: null }]
		const { host } = new URL(server.url)
		const limited = (allowed_hosts: ReadonlyArray<string>): EnvironmentNetworking => ({
			type: "limited",
			allow_mcp_servers: false,
			allow_package_managers: false,
			allowed_hosts,
		})
		const closed = session({})
		await prepare(closed.mcp, turn(servers, limited(["api.openai.com"])))
		expect(closed.describe("docs")).toContain("network rules do not allow")
		expect(server.methods).toEqual([])

		const { mcp, call } = session({})
		await prepare(mcp, turn(servers, limited([host])))
		expect(await call("mcp__docs__echo", { text: "in" })).toMatchObject({ isError: false })
		const sent = server.methods.length
		await prepare(mcp, turn(servers, limited([])))
		expect(await call("mcp__docs__echo", { text: "out" })).toMatchObject({
			output: [{ type: "text", text: expect.stringContaining("network rules do not allow") }],
			isError: true,
		})
		expect(server.methods.length).toBe(sent)
	})

	it("keeps a newer turn's network rules when an older turn's arrive late, and lists nothing for the older turn", async () => {
		const server = await scripted()
		const servers = [{ name: "docs", url: server.url, credential_id: null, vault_id: null }]
		const { host } = new URL(server.url)
		const limited = (allowed_hosts: ReadonlyArray<string>): EnvironmentNetworking => ({
			type: "limited",
			allow_mcp_servers: false,
			allow_package_managers: false,
			allowed_hosts,
		})
		const { mcp, kv, state, describe } = session({})
		state.turn = 2
		await prepare(mcp, turn(servers, limited([])), 2)
		const kept = kv.get("mcp-turn")
		expect(mcp.publish(1, turn(servers, limited([host])))).toBe(false)
		await mcp.discover(1)
		expect(kv.get("mcp-turn")).toBe(kept)
		expect(server.methods).toEqual([])
		expect(describe("docs")).toContain("network rules do not allow")
		expect(mcp.publish(2, turn(servers, limited([])))).toBe(true)
		state.turn = 3
		await prepare(mcp, turn(servers, limited([host])), 3)
		expect(server.methods).toContain("tools/list")
	})

	it("tells the model an unconfirmed call to a tool marked idempotent may run again", async () => {
		const outcome = async (idempotent: boolean) => {
			const kv = new Map<string, string>()
			const vaults: SessionVaults = {
				api: async () => ({ ok: false, message: "unexpected API call" }),
				list: async () => ({ ok: true, tools: [echo] }),
				call: async () => ({
					ok: false,
					kind: "connection",
					message: "The MCP server's answer could not be returned.",
					unconfirmed: true,
				}),
			}
			const mcp = makeSessionMcp({
				session: "ses_test",
				kv: { get: (key) => kv.get(key), put: (key, value) => kv.set(key, value) },
				vaults,
				admittedTurn: () => 1,
				agentTools: () => [
					{
						...allowMcp("docs"),
						...(idempotent ? { configs: [{ name: "echo", idempotent: true }] } : {}),
					},
				],
			})
			const binding = { name: "docs", url: URL_, credential_id: "cred_1", vault_id: "vlt_1" }
			expect(mcp.publish(1, turn([binding]))).toBe(true)
			await mcp.discover(1)
			const tool = mcp
				.extensions()
				.flatMap((extension) => extension.tools ?? [])
				.find((registered) => registered.name === "mcp__docs__echo")!
			return { replay: tool.replay, result: await tool.execute({}, {} as never, {} as never) }
		}
		const plain = await outcome(false)
		expect(plain.replay).toBe("unsafe")
		expect(JSON.stringify(plain.result)).toContain("Check the provider before retrying.")
		expect(JSON.stringify(plain.result)).not.toContain("idempotent")
		const marked = await outcome(true)
		expect(marked.replay).toBe("safe")
		expect(JSON.stringify(marked.result)).toContain("calling it again with the same input is safe")
	})

	it("asks a credential's vault for nothing once the turn is interrupted, superseded or forbidden the host", async () => {
		const asked: Array<string> = []
		const state = { turn: 1 }
		const kv = new Map<string, string>()
		const vaults: SessionVaults = {
			api: async () => ({ ok: false, message: "unexpected API call" }),
			list: async (vault, credential) => {
				asked.push(`list ${vault}/${credential}`)
				return { ok: true, tools: [echo] }
			},
			call: async (vault, credential) => {
				asked.push(`call ${vault}/${credential}`)
				return { ok: true, content: [], isError: false }
			},
		}
		const mcp = makeSessionMcp({
			session: "ses_test",
			kv: { get: (key) => kv.get(key), put: (key, value) => kv.set(key, value) },
			vaults,
			admittedTurn: () => state.turn,
			agentTools: () => [allowMcp("docs")],
		})
		const binding = { name: "docs", url: URL_, credential_id: "cred_1", vault_id: "vlt_1" }
		const limited = (allowed_hosts: ReadonlyArray<string>): EnvironmentNetworking => ({
			type: "limited",
			allow_mcp_servers: false,
			allow_package_managers: false,
			allowed_hosts,
		})
		const call = (signal?: AbortSignal) =>
			mcp
				.extensions()
				.flatMap((extension) => extension.tools ?? [])
				.find((registered) => registered.name === "mcp__docs__echo")!
				.execute({}, {} as never, { abortSignal: signal } as never)

		state.turn = 2
		expect(mcp.publish(1, turn([binding]))).toBe(true)
		await mcp.discover(1)
		state.turn = 1
		const gone = new AbortController()
		gone.abort()
		await mcp.discover(1, gone.signal)
		expect(mcp.publish(1, turn([binding], limited([])))).toBe(true)
		await mcp.discover(1)
		expect(asked).toEqual([])

		state.turn = 2
		expect(mcp.publish(2, turn([binding]))).toBe(true)
		await mcp.discover(2)
		expect(asked).toEqual(["list vlt_1/cred_1"])
		expect(await call(gone.signal)).toMatchObject({
			output: [{ type: "text", text: expect.stringContaining("interrupted") }],
			isError: true,
		})
		expect(mcp.publish(2, turn([binding], limited([])))).toBe(true)
		expect(await call()).toMatchObject({
			output: [{ type: "text", text: expect.stringContaining("network rules do not allow") }],
			isError: true,
		})
		expect(asked).toEqual(["list vlt_1/cred_1"])
		expect(mcp.publish(2, turn([binding]))).toBe(true)
		expect(await call()).toMatchObject({ isError: false })
		expect(asked).toEqual(["list vlt_1/cred_1", "call vlt_1/cred_1"])
	})

	it("asks a server behind a vault for its views when the session's client shows them, and names the server on the result", async () => {
		const server = await scripted({
			tools: [{ ...echo, _meta: { ui: { resourceUri: "ui://docs/echo" } } }],
		})
		const binding = { name: "docs", url: server.url, credential_id: "cred_1", vault_id: "vlt_1" }
		const published = async (servers: Parameters<typeof turn>[0]) => {
			const { mcp, call } = session({ cred_1: server.url })
			await prepare(mcp, turn(servers))
			const { details } = (await call("mcp__docs__echo", { text: "x" })) as {
				readonly details: { readonly "checkfu.mcp-published": Schema.Json }
			}
			return details["checkfu.mcp-published"]
		}
		expect(await published([{ ...binding, views: true }])).toMatchObject({
			content: [{ type: "text", text: expect.stringContaining("echo:x") }],
			ui: { server_name: "docs", uri: "ui://docs/echo" },
		})
		expect(server.declared.slice(-1)).toEqual([
			{ "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } },
		])
		expect(await published([binding])).not.toHaveProperty("ui")
		expect(server.declared.at(-1)).toBeUndefined()
	})

	it("stops waiting for a vault and tells it which call to cut off when the turn is interrupted", async () => {
		const server = await scripted()
		const servers = [{ name: "docs", url: server.url, credential_id: "cred_1", vault_id: "vlt_1" }]
		const first = session({ cred_1: server.url })
		await prepare(first.mcp, turn(servers))
		const { call } = session({ cred_1: server.url }, first.kv)
		const listed = server.methods.length
		const release = server.holdHandshakes()
		const interrupt = new AbortController()
		const calling = call("mcp__docs__echo", { text: "never" }, interrupt.signal)
		while (!server.methods.slice(listed).includes("initialize")) {
			await sleep(5)
		}
		interrupt.abort()
		expect(await within(calling)).toMatchObject({
			output: [{ type: "text", text: expect.stringContaining("interrupted") }],
			isError: true,
		})
		release()
		await sleep(50)
		expect(server.methods.slice(listed)).toEqual(["server/discover", "initialize"])
	})

	it("sends no request for a turn that is no longer the session's current one", async () => {
		const server = await scripted()
		const { mcp, call, state } = session({})
		await prepare(
			mcp,
			turn([{ name: "docs", url: server.url, credential_id: null, vault_id: null }]),
		)
		const sent = server.methods.length
		const release = server.holdHandshakes()
		server.expireSessions()
		expect(await call("mcp__docs__echo", { text: "expired" })).toMatchObject({ isError: true })
		const late = call("mcp__docs__echo", { text: "late" })
		while (!server.methods.slice(sent).includes("initialize")) {
			await sleep(5)
		}
		state.turn = 2
		release()
		expect(await late).toMatchObject({
			output: [{ type: "text", text: expect.stringContaining("no longer the session's current") }],
			isError: true,
		})
		expect(server.methods.slice(sent)).toEqual(["tools/call", "server/discover", "initialize"])
	})

	it("sends no tool request when the turn is interrupted during a slow handshake", async () => {
		const server = await scripted()
		const servers = [{ name: "docs", url: server.url, credential_id: null, vault_id: null }]
		const first = session({})
		await prepare(first.mcp, turn(servers))
		const { call } = session({}, first.kv)
		const listed = server.methods.length
		const release = server.holdHandshakes()
		const interrupt = new AbortController()
		const calling = call("mcp__docs__echo", { text: "never" }, interrupt.signal)
		while (!server.methods.slice(listed).includes("initialize")) {
			await sleep(5)
		}
		interrupt.abort()
		expect(await calling).toMatchObject({
			output: [{ type: "text", text: expect.stringContaining("interrupted") }],
			isError: true,
		})
		release()
		await sleep(50)
		expect(server.methods.slice(listed)).toEqual(["server/discover", "initialize"])
	})

	it("does not keep a connection that failed: the next call connects again", async () => {
		const server = await real()
		const servers = [{ name: "docs", url: server.url, credential_id: "cred_1", vault_id: "vlt_1" }]
		const first = session({ cred_1: server.url })
		await prepare(first.mcp, turn(servers))
		const { call } = session({ cred_1: server.url }, first.kv)
		server.accept([])
		expect(await call("mcp__docs__echo", { text: "refused" })).toMatchObject({
			output: [{ type: "text", text: expect.stringContaining("401") }],
			isError: true,
		})
		server.accept([TOKEN])
		expect(await call("mcp__docs__echo", { text: "back" })).toMatchObject({
			output: [{ type: "text", text: "echo:back" }],
			isError: false,
		})
	})

	it("keeps the client when one call is answered with an error, and opens a new one when its session ends", async () => {
		const server = await scripted()
		const { mcp, call } = session({})
		await prepare(
			mcp,
			turn([{ name: "docs", url: server.url, credential_id: null, vault_id: null }]),
		)
		const [failed, echoed] = await Promise.all([
			call("mcp__docs__boom", {}),
			call("mcp__docs__echo", { text: "beside", delay_ms: 30 }),
		])
		expect(failed).toMatchObject({
			output: [
				{ type: "text", text: expect.stringContaining("Check the provider before retrying.") },
			],
			isError: true,
		})
		expect(JSON.stringify(failed)).not.toContain("boom failed")
		expect(echoed).toMatchObject({
			output: [{ type: "text", text: "echo:beside:scripted-1" }],
			isError: false,
		})
		expect(await call("mcp__docs__echo", { text: "after" })).toMatchObject({
			output: [{ type: "text", text: "echo:after:scripted-1" }],
		})
		expect(server.methods.filter((method) => method === "initialize")).toHaveLength(1)

		server.expireSessions()
		expect(await call("mcp__docs__echo", { text: "expired" })).toMatchObject({ isError: true })
		expect(await call("mcp__docs__echo", { text: "again" })).toMatchObject({
			output: [{ type: "text", text: "echo:again:scripted-2" }],
			isError: false,
		})
	})

	it("stops reading a tool list once it passes what a session keeps, from a vault or by itself, and does not ask again", async () => {
		const pageBytes = 64 * 1024
		for (const credential of [null, "cred_1"]) {
			const huge = await scripted({ pages: 40, pageBytes })
			const small = await scripted()
			const { mcp, call, describe } = session({ cred_1: huge.url })
			const hugeServer = {
				name: "huge",
				url: huge.url,
				credential_id: credential,
				vault_id: credential === null ? null : "vlt_1",
			}
			await prepare(
				mcp,
				turn([hugeServer, { name: "small", url: small.url, credential_id: null, vault_id: null }]),
			)
			expect(describe("huge")).toContain(String(MAX_TOOL_LIST_BYTES))
			const pagesRead = huge.methods.filter((method) => method === "tools/list").length
			expect(pagesRead).toBeLessThanOrEqual(Math.ceil(MAX_TOOL_LIST_BYTES / pageBytes) + 1)
			expect(await call("mcp__small__echo", { text: "fine" })).toMatchObject({ isError: false })
			await prepare(mcp, turn([hugeServer]))
			expect(huge.methods.filter((method) => method === "tools/list")).toHaveLength(pagesRead)
		}
	})
})

describe("Vault MCP event transport", () => {
	const credentialId = "cred_events"
	const signingSecret = "fixture-subscription-signing-secret"
	const subscribe = {
		jsonrpc: "2.0",
		id: "subscribe-request",
		method: "events/subscribe",
		params: {
			name: "record.changed",
			arguments: { record: "fixture" },
			cursor: null,
			delivery: {
				mode: "webhook",
				url: "https://hooks.example.com/callback",
				secret: signingSecret,
			},
		},
	} as const

	const connections = (network: typeof fetch, held = exactToken(TOKEN, URL_)) => {
		const database = makeCustodyDatabase()
		const encryption = testCustodyEncryption()
		const custody = makeSecretCustody(database.sql, undefined, encryption)
		const grants = makeOAuthGrantStore(database.sql, custody, encryption)
		const credentials = makeOAuthCredentials(custody, grants, {
			fetch: network,
			now: () => 1,
			live: async () => true,
			retain: () => undefined,
		})
		custody.put(credentialId, held, "create")
		const currentAuthorization = () => {
			const authorization = credentials.authorization(credentialId)
			if (authorization === null) {
				throw new Error("The fixture did not create a Vault authorization.")
			}
			return authorization
		}
		return {
			custody,
			vault: makeVaultMcp(custody, network, credentials.resolve),
			authorization: currentAuthorization(),
			currentAuthorization,
			close: () => database.close(),
		}
	}

	it.for(["json", "sse"] as const)(
		"uses the bound Vault credential for one %s Events request",
		async (encoding) => {
			const requests: Array<Request> = []
			const fixture = connections(async (input, init) => {
				const request = new Request(input, init)
				requests.push(request)
				const receipt = {
					jsonrpc: "2.0",
					id: subscribe.id,
					result: { id: "remote-lease", diagnostic: [TOKEN, signingSecret] },
				}
				return encoding === "json"
					? Response.json(receipt)
					: new Response(
							':keepalive\n\ndata: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}\n\n' +
								`data: ${JSON.stringify(receipt)}\n\n`,
							{ headers: { "content-type": "text/event-stream" } },
						)
			})
			try {
				expect(
					await fixture.vault.eventRpc(
						credentialId,
						URL_,
						subscribe,
						"subscribe",
						fixture.authorization,
					),
				).toEqual({
					status: "received",
					message: {
						jsonrpc: "2.0",
						id: subscribe.id,
						result: { id: "remote-lease", diagnostic: [REDACTED, REDACTED] },
					},
				})
				expect(requests).toHaveLength(1)
				const request = requests[0]
				expect(request).toBeDefined()
				expect(request?.url).toBe(URL_)
				expect(request?.method).toBe("POST")
				expect(request?.redirect).toBe("manual")
				expect(request?.headers.get("authorization")).toBe(`Bearer ${TOKEN}`)
				expect(request?.headers.get("mcp-method")).toBe("events/subscribe")
				expect(request?.headers.get("mcp-protocol-version")).toBe("2026-07-28")
				expect(request?.headers.get("accept")).toMatch(/application\/json.*text\/event-stream/u)
				expect(await request?.json()).toMatchObject({
					...subscribe,
					params: {
						...subscribe.params,
						_meta: {
							"io.modelcontextprotocol/protocolVersion": "2026-07-28",
							"io.modelcontextprotocol/clientCapabilities": {},
						},
					},
				})
			} finally {
				fixture.close()
			}
		},
	)

	it.for([
		"lost response",
		"redirect",
		"wrong ID",
		"oversized response",
		"empty response",
	] as const)("does not send a second Events write after a %s", async (failure) => {
		const sent: Array<string> = []
		const fixture = connections(async (input, init) => {
			const request = new Request(input, init)
			sent.push(request.url)
			switch (failure) {
				case "lost response":
					throw new Error("The fixture committed, then the connection closed.")
				case "redirect":
					return new Response(null, {
						status: 307,
						headers: { location: "https://other.example/mcp" },
					})
				case "wrong ID":
					return Response.json({ jsonrpc: "2.0", id: "wrong", result: { id: "remote-lease" } })
				case "empty response":
					return new Response(null, { status: 202 })
				case "oversized response":
					return Response.json({
						jsonrpc: "2.0",
						id: subscribe.id,
						result: { data: "x".repeat(256 * 1024) },
					})
			}
		})
		try {
			expect(
				await fixture.vault.eventRpc(
					credentialId,
					URL_,
					subscribe,
					"subscribe",
					fixture.authorization,
				),
			).toEqual({ status: "uncertain" })
			expect(sent).toEqual([URL_])
			fixture.custody.erase(credentialId)
			expect(
				await fixture.vault.eventRpc(
					credentialId,
					URL_,
					subscribe,
					"after-revoke",
					fixture.authorization,
				),
			).toEqual({ status: "refused" })
			expect(sent).toEqual([URL_])
		} finally {
			fixture.close()
		}
	})

	it("refuses a different destination or stale Vault authorization before transport", async () => {
		const sent: Array<Request> = []
		const fixture = connections(async (input, init) => {
			sent.push(new Request(input, init))
			return new Response(null, { status: 500 })
		})
		try {
			const call = (url: string, authorization: string) =>
				fixture.vault.eventRpc(credentialId, url, subscribe, "subscribe", authorization)
			expect(await call("https://other.example/mcp", fixture.authorization)).toEqual({
				status: "refused",
			})
			expect(await call(URL_, "stale-authorization")).toEqual({ status: "refused" })
			expect(await call("https://127.0.0.1/mcp", fixture.authorization)).toEqual({
				status: "refused",
			})
			expect(sent).toEqual([])
		} finally {
			fixture.close()
		}
	})

	it.effect(
		"uses the package wire shapes for discovery, refresh and cleanup under the same Vault authorization",
		() => {
			const seen: Array<Schema.JsonObject> = []
			const leases = new Map<string, string>()
			const callback = "https://hooks.example.com/callback"
			const address = URL_
			const payload = { record: "fixture" }
			const started = Date.now()
			const hour = 60 * 60 * 1000
			let now = started
			const tenantClient = makeTenantClientMemory(() => now)
			const automationClient = makeAutomationClientMemory(() => now)
			const fixture = connections(async (input, init) => {
				const request = new Request(input, init)
				const body = Schema.decodeUnknownSync(Schema.JsonObject)(await request.json())
				seen.push(body)
				expect(request.headers.get("authorization")).toBe(`Bearer ${TOKEN}`)
				const tuple = () => {
					const params = Schema.decodeUnknownSync(Schema.JsonObject)(body.params)
					const delivery = Schema.decodeUnknownSync(Schema.JsonObject)(params.delivery)
					return JSON.stringify([params.name, params.arguments, delivery.url])
				}
				const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id: body.id, result })
				switch (body.method) {
					case "server/discover":
						return reply({ capabilities: { events: {} } })
					case "events/list":
						return String(body.id).endsWith("/1")
							? reply({
									events: [{ name: "other.changed", delivery: ["webhook"] }],
									nextCursor: "page:second",
								})
							: reply({ events: [{ name: "record.changed", delivery: ["webhook"] }] })
					case "events/subscribe": {
						const key = tuple()
						const id = leases.get(key) ?? `remote-lease-${leases.size + 1}`
						leases.set(key, id)
						return reply({
							id,
							refreshBefore: new Date(now + hour).toISOString(),
							cursor: null,
							truncated: false,
						})
					}
					case "events/unsubscribe":
						leases.delete(tuple())
						return reply({})
					default:
						throw new Error("The fixture received an unexpected event method.")
				}
			})
			let credentialOwned = true
			const control = makeMcpEventControl(
				{
					mcpEventRpc: (vault, ...rpc) =>
						Effect.promise(() => {
							expect(vault).toBe("vault-fixture")
							return fixture.vault.eventRpc(...rpc)
						}),
				},
				(target) =>
					Effect.sync(() => credentialOwned && target.workspaceId === "workspace-fixture"),
			)
			const target = {
				workspaceId: "workspace-fixture",
				vaultId: "vault-fixture",
				credentialId,
				authorization: fixture.authorization,
				address,
				args: payload,
				name: "record.changed",
				callbackUrl: callback,
			}
			const secret = Redacted.make("whsec_" + btoa("fixture-registration-signing-secret"))
			const remote = McpEventRegistration.toLayer(
				Effect.succeed(makeMcpEventRegistration(control, () => Effect.succeed(secret))),
			)
			const runnerLayer = McpEventRunnerLive.pipe(
				Layer.provide([tenantClient.layer, automationClient.layer, remote, RuntimeContext.phantom]),
			)
			return Effect.gen(function* () {
				yield* TestClock.setTime(started)
				expect(yield* control.discover(target, "discovery")).toEqual({
					status: "listed",
					events: ["other.changed", "record.changed"],
				})
				const tenants = yield* TenantClient
				const runner = yield* McpEventRunner
				const tenant = tenants.forTenant(target.workspaceId)
				const subscription_id = "vault-scheduled-fixture"
				const configured = yield* tenant.configureMcpEventSubscription({
					id: subscription_id,
					configuration: {
						workspace_id: WorkspaceId.make(target.workspaceId),
						automation_id: AutomationId.make("auto_transport_fixture"),
						vault_id: VaultId.make(target.vaultId),
						credential_id: CredentialId.make(target.credentialId),
						credential_revision: fixture.authorization,
						address,
						callback_url: callback,
						event: target.name,
						arguments_json: JSON.stringify(payload),
						reconcile_by_subscribe: true,
					},
				})
				if (configured.configured) {
					yield* runner.onConfigured(target.workspaceId, subscription_id)
				}
				for (let step = 0; step < 20; step += 1) {
					yield* TestClock.adjust("1 millis")
					yield* Effect.yieldNow
					if ((yield* tenant.getMcpEventSubscription(subscription_id))?.status === "active") {
						break
					}
				}
				expect(yield* tenant.getMcpEventSubscription(subscription_id)).toMatchObject({
					status: "active",
					attempt: 1,
					lease: { remote_id: "remote-lease-1", refresh_before: started + hour },
				})
				now = started + (3 * hour) / 4
				yield* TestClock.setTime(now)
				for (let step = 0; step < 20; step += 1) {
					yield* Effect.yieldNow
					if ((yield* tenant.getMcpEventSubscription(subscription_id))?.attempt === 2) {
						break
					}
					yield* TestClock.adjust("1 millis")
				}
				expect(yield* tenant.getMcpEventSubscription(subscription_id)).toMatchObject({
					status: "active",
					attempt: 2,
					lease: { remote_id: "remote-lease-1", refresh_before: now + hour },
				})
				expect([...leases.values()]).toEqual(["remote-lease-1"])
				const rev1 = yield* tenant.revokeMcpEventSubscription(subscription_id)
				if (rev1.revoked) {
					yield* runner.onRevoked(target.workspaceId, subscription_id)
				}
				const rev2 = yield* tenant.revokeMcpEventSubscription(subscription_id)
				if (rev2.revoked) {
					yield* runner.onRevoked(target.workspaceId, subscription_id)
				}
				for (let step = 0; step < 20; step += 1) {
					yield* Effect.yieldNow
					if ((yield* tenant.getMcpEventSubscription(subscription_id))?.cleanup === "removed") {
						break
					}
					yield* TestClock.adjust("1 millis")
				}
				expect(yield* tenant.getMcpEventSubscription(subscription_id)).toMatchObject({
					status: "revoked",
					cleanup: "removed",
				})
				expect(leases.size).toBe(0)
				credentialOwned = false
				expect(yield* control.remove(target, "after-revoke")).toEqual({
					status: "refused",
				})
				expect(seen.map((body) => body.method)).toEqual([
					"server/discover",
					"events/list",
					"events/list",
					"events/subscribe",
					"events/subscribe",
					"events/unsubscribe",
				])
				expect(seen[2]?.params).toMatchObject({ cursor: "page:second" })
				const expectedSubscription = {
					name: target.name,
					arguments: payload,
					delivery: { mode: "webhook", url: callback, secret: Redacted.value(secret) },
					cursor: null,
				}
				expect(seen[3]?.params).toMatchObject(expectedSubscription)
				expect(seen[4]?.params).toEqual(seen[3]?.params)
				expect(seen[5]?.params).toMatchObject({
					name: target.name,
					arguments: payload,
					delivery: { mode: "webhook", url: callback },
				})
				expect(JSON.stringify(seen[5])).not.toContain(Redacted.value(secret))
			}).pipe(
				Effect.scoped,
				Effect.ensuring(
					Effect.sync(() => {
						tenantClient.close()
						automationClient.close()
						fixture.close()
					}),
				),
				Effect.provide([tenantClient.layer, runnerLayer, RuntimeContext.phantom]),
			)
		},
	)

	it.effect(
		"takes over a cleanup claim whose process stopped before settling it, once its next alarm is armed",
		() => {
			const unsubscribes: Array<string> = []
			const callback = "https://hooks.example.com/callback"
			const started = Date.now()
			let now = started
			const tenantClient = makeTenantClientMemory(() => now)
			const automationClient = makeAutomationClientMemory(() => now)
			let cutArms = 0
			const armCut = Layer.succeed(AutomationClient, {
				...automationClient.service,
				forAutomation: (id) => ({
					...automationClient.service.forAutomation(id),
					armMcpEventRecovery: () =>
						cutArms-- > 0 ? Effect.die(new Error("object unreachable")) : Effect.void,
				}),
			})
			const fixture = connections(async (input, init) => {
				const body = Schema.decodeUnknownSync(Schema.JsonObject)(
					await new Request(input, init).json(),
				)
				const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id: body.id, result })
				switch (body.method) {
					case "events/subscribe":
						return reply({
							id: "remote-lease-1",
							refreshBefore: new Date(now + 60 * 60 * 1000).toISOString(),
							cursor: null,
							truncated: false,
						})
					case "events/unsubscribe":
						unsubscribes.push(String(body.id))
						return reply({})
					default:
						throw new Error("The fixture received an unexpected event method.")
				}
			})
			const control = makeMcpEventControl(
				{ mcpEventRpc: (_vault, ...rpc) => Effect.promise(() => fixture.vault.eventRpc(...rpc)) },
				() => Effect.succeed(true),
			)
			const secret = Redacted.make("whsec_" + btoa("fixture-registration-signing-secret"))
			const remote = McpEventRegistration.toLayer(
				Effect.succeed(makeMcpEventRegistration(control, () => Effect.succeed(secret))),
			)
			const runnerLayer = McpEventRunnerLive.pipe(
				Layer.provide([tenantClient.layer, armCut, remote, RuntimeContext.phantom]),
			)
			return Effect.gen(function* () {
				yield* TestClock.setTime(started)
				const tenant = (yield* TenantClient).forTenant("workspace-fixture")
				const runner = yield* McpEventRunner
				const id = "claimed-cleanup-fixture"
				yield* tenant.configureMcpEventSubscription({
					id,
					configuration: {
						workspace_id: WorkspaceId.make("workspace-fixture"),
						automation_id: AutomationId.make("auto_transport_fixture"),
						vault_id: VaultId.make("vault-fixture"),
						credential_id: CredentialId.make(credentialId),
						credential_revision: fixture.authorization,
						address: URL_,
						callback_url: callback,
						event: "record.changed",
						arguments_json: JSON.stringify({ record: "fixture" }),
						reconcile_by_subscribe: false,
					},
				})
				yield* runner.onConfigured("workspace-fixture", id)
				for (let step = 0; step < 20; step += 1) {
					yield* TestClock.adjust("1 millis")
					yield* Effect.yieldNow
					if ((yield* tenant.getMcpEventSubscription(id))?.status === "active") {
						break
					}
				}
				expect(yield* tenant.revokeMcpEventSubscription(id)).toMatchObject({ revoked: true })
				// The process that claims the cleanup stops before it removes the remote lease. This one still
				// holds the timer of the lease's renewal, which must not keep it from taking the cleanup over.
				expect(
					yield* tenant.claimMcpEventCleanup({ id, remote_id: "remote-lease-1" }),
				).toMatchObject({ claimed: true })

				cutArms = 1
				const cut = yield* Effect.exit(runner.recoverSubscription("workspace-fixture", id))
				expect(Exit.isFailure(cut)).toBe(true)
				yield* runner.recoverSubscription("workspace-fixture", id)
				yield* Effect.yieldNow
				expect(yield* tenant.getMcpEventSubscription(id)).toMatchObject({ cleanup: "claimed" })
				expect(unsubscribes).toEqual([])

				now = started + 31_000
				yield* TestClock.setTime(now)
				yield* runner.recoverSubscription("workspace-fixture", id)
				for (let step = 0; step < 20; step += 1) {
					yield* Effect.yieldNow
					if ((yield* tenant.getMcpEventSubscription(id))?.cleanup === "removed") {
						break
					}
					yield* TestClock.adjust("1 millis")
				}
				expect(yield* tenant.getMcpEventSubscription(id)).toMatchObject({
					status: "revoked",
					cleanup: "removed",
				})
				expect(unsubscribes).toHaveLength(1)
			}).pipe(
				Effect.scoped,
				Effect.ensuring(
					Effect.sync(() => {
						tenantClient.close()
						automationClient.close()
						fixture.close()
					}),
				),
				Effect.provide([tenantClient.layer, runnerLayer, RuntimeContext.phantom]),
			)
		},
	)

	it("rejects an event credential that would replace protocol metadata", async () => {
		const outbound: Array<Request> = []
		const fixture = connections(
			async (input, init) => {
				outbound.push(new Request(input, init))
				return new Response(null, { status: 500 })
			},
			{
				token: TOKEN,
				auth: {
					type: "static_secret",
					scope: { match: "exact", targets: [URL_] },
					send: { type: "header", name: "MCP-Method", value: "{token}" },
				},
			},
		)
		try {
			expect(
				await fixture.vault.eventRpc(
					credentialId,
					URL_,
					subscribe,
					"colliding-header",
					fixture.currentAuthorization(),
				),
			).toEqual({ status: "refused" })
			expect(outbound).toEqual([])
		} finally {
			fixture.close()
		}
	})

	it("stops listing Events on a repeated cursor and checks ownership before each page", async () => {
		const sent: Array<Schema.JsonObject> = []
		const fixture = connections(async (input, init) => {
			const body = Schema.decodeUnknownSync(Schema.JsonObject)(
				await new Request(input, init).json(),
			)
			sent.push(body)
			return Response.json({
				jsonrpc: "2.0",
				id: body.id,
				result:
					body.method === "server/discover"
						? { capabilities: { events: {} } }
						: { events: [], nextCursor: "same-cursor" },
			})
		})
		try {
			let maxCalls = 100
			const control = makeMcpEventControl(
				{ mcpEventRpc: (_vault, ...rpc) => Effect.promise(() => fixture.vault.eventRpc(...rpc)) },
				() => Effect.sync(() => sent.length < maxCalls),
			)
			const target = {
				workspaceId: "workspace-fixture",
				vaultId: "vault-fixture",
				credentialId,
				address: URL_,
				authorization: fixture.authorization,
			}
			expect(await Effect.runPromise(control.discover(target, "loop"))).toEqual({
				status: "refused",
			})
			expect(sent.map(({ id }) => id)).toEqual(["loop/discover", "loop/list/1", "loop/list/2"])
			sent.length = 0
			maxCalls = 2
			expect(await Effect.runPromise(control.discover(target, "revoked"))).toEqual({
				status: "refused",
			})
			expect(sent.map(({ id }) => id)).toEqual(["revoked/discover", "revoked/list/1"])
		} finally {
			fixture.close()
		}
	})
})
