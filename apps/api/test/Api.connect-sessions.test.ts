import { createHash } from "node:crypto"
import { VaultId } from "@checkfu/domain/Vault"
import { WORKSPACE_HEADER, WorkspaceId } from "@checkfu/sdk/Schemas"
import { describe, expect, it } from "@effect/vitest"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import * as Mac from "effect/crypto/Mac"
import * as SecureRandom from "effect/crypto/SecureRandom"
import { vi } from "vitest"
import { mintConnectToken } from "../src/Connection/ConnectToken.ts"
import { connectSigningSecret } from "../src/Http/ConnectSessionsHandlers.ts"
import { makeApiHandler } from "../src/Http/Router.ts"
import { CatalogCredentialNetwork } from "../src/Http/VaultsHandlers.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"
import { makeVaultsTestLayer } from "./helpers/VaultsHarness.ts"
import { WebhookSigningMasterKeyTest } from "../src/Webhooks/WebhookSigning.ts"

const TOKEN = "connect_SECRET_do_not_leak_4f9a"
const WRONG = "connect_WRONG_do_not_leak_77c1"

interface ConnectSession {
	readonly type: string
	readonly token: string
	readonly url: string
	readonly vault_id: string
	readonly end_user: string | null
	readonly expires_at: string
}

const service = vi.fn<typeof fetch>(async (input) =>
	new Request(input).headers.get("authorization") === "Bearer " + TOKEN
		? Response.json({ object: "account", id: "acct_fixture" })
		: Response.json({ error: { message: "Invalid API key " + WRONG } }, { status: 401 }),
)

type Send = (
	method: string,
	path: string,
	payload?: unknown,
	headers?: Record<string, string>,
) => Effect.Effect<Response>

const world = async <A, E>(body: (send: Send) => Effect.Effect<A, E>): Promise<A> => {
	const base = makePiDurableTestLayer(
		async (model) => makeAssistantReply(model, null, "unused", 1, 1),
		{ vaults: makeVaultsTestLayer().layer },
	)
	try {
		return await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch: apiFetch } = yield* makeApiHandler.pipe(
					Effect.provideService(CatalogCredentialNetwork, service),
				)
				return yield* body((method, path, payload, headers = AUTH_HEADERS) =>
					sendRequest(apiFetch, {
						method,
						path,
						...(typeof payload === "string"
							? {
									rawBody: payload,
									headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
								}
							: { headers, ...(payload === undefined ? {} : { body: payload }) }),
					}),
				)
			}).pipe(Effect.scoped, Effect.provide(base.layer)),
		)
	} finally {
		await base.closeAll()
	}
}

const json = <A>(response: Response) => Effect.promise(() => response.json() as Promise<A>)

const created = (send: Send, body: unknown, headers?: Record<string, string>) =>
	Effect.gen(function* () {
		const response = yield* send("POST", "/v1/connect_sessions", body, headers)
		expect(response.status).toBe(201)
		return yield* json<ConnectSession>(response)
	})

const decodeClaims = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject))
const claimsOf = (token: string) =>
	decodeClaims(
		Buffer.from(token.slice("cns_tok_".length).split(".")[0] ?? "", "base64url").toString(),
	)

describe("Connect sessions", () => {
	it("creates a link for an end user's vault, creating the vault once", async () => {
		await world((send) =>
			Effect.gen(function* () {
				expect((yield* send("POST", "/v1/connect_sessions", { end_user: "u1" }, {})).status).toBe(
					401,
				)
				const before = yield* Clock.currentTimeMillis
				const first = yield* created(send, { end_user: "user_alice" })
				expect(first).toMatchObject({ type: "connect_session", end_user: "user_alice" })
				expect(first.token).toMatch(/^cns_tok_[\w-]+\.[\w-]+$/u)
				expect(first.url).toBe(`http://localhost/v1/connect/${first.token}`)
				const lifetime = Date.parse(first.expires_at) - before
				expect(lifetime).toBeGreaterThan(898_000)
				expect(lifetime).toBeLessThan(960_000)
				const vaults = yield* json<{ readonly data: ReadonlyArray<{ readonly id: string }> }>(
					yield* send("GET", "/v1/vaults?end_user=user_alice"),
				)
				expect(vaults.data.map(({ id }) => id)).toEqual([first.vault_id])
				const second = yield* created(send, {
					end_user: "user_alice",
					services: ["stripe", "meilisearch", "stripe"],
					return_url: "https://app.example.com/done?step=2",
					expires_in: 60,
				})
				expect(second.vault_id).toBe(first.vault_id)
				expect(claimsOf(second.token)).toEqual({
					workspace_id: "ws_default",
					vault_id: first.vault_id,
					services: ["stripe", "meilisearch"],
					return_url: "https://app.example.com/done?step=2",
					exp: Math.floor(Date.parse(second.expires_at) / 1000),
				})
				expect(claimsOf(first.token)).toMatchObject({ services: null, return_url: null })
			}),
		)
	})

	it("creates a link for a vault by ID, in the caller's workspace only", async () => {
		await world((send) =>
			Effect.gen(function* () {
				const vault = yield* json<{ readonly id: string }>(
					yield* send("POST", "/v1/vaults", { display_name: "Keys" }),
				)
				expect(yield* created(send, { vault_id: vault.id })).toMatchObject({
					vault_id: vault.id,
					end_user: null,
				})
				const other = yield* json<{ readonly id: string }>(
					yield* send("POST", "/v1/workspaces", { name: "Other" }),
				)
				const elsewhere = { ...AUTH_HEADERS, [WORKSPACE_HEADER]: other.id }
				const foreign = yield* send(
					"POST",
					"/v1/connect_sessions",
					{ vault_id: vault.id },
					elsewhere,
				)
				expect(foreign.status).toBe(404)
				const scoped = yield* created(send, { end_user: "user_alice" }, elsewhere)
				expect(claimsOf(scoped.token)).toMatchObject({ workspace_id: other.id })
				expect((yield* send("POST", `/v1/vaults/${vault.id}/archive`)).status).toBe(200)
				expect((yield* send("POST", "/v1/connect_sessions", { vault_id: vault.id })).status).toBe(
					409,
				)
				expect(
					(yield* send("POST", "/v1/connect_sessions", { vault_id: "vault_absent" })).status,
				).toBe(404)
			}),
		)
	})

	it("refuses a request it cannot turn into a safe link", async () => {
		await world((send) =>
			Effect.gen(function* () {
				const vault = yield* json<{ readonly id: string }>(
					yield* send("POST", "/v1/vaults", { display_name: "Keys" }),
				)
				for (const body of [
					{},
					{ end_user: "user_alice", vault_id: vault.id },
					{ end_user: "user_alice", return_url: "http://app.example.com/done" },
					{ end_user: "user_alice", return_url: "https://localhost/done" },
					{ end_user: "user_alice", return_url: "https://app.example.com/done#part" },
					{ end_user: "user_alice", return_url: "javascript:alert(1)" },
					{ end_user: "user_alice", expires_in: 59 },
					{ end_user: "user_alice", expires_in: 3601 },
					{ end_user: "user_alice", services: [] },
					{ end_user: "user_alice", services: ["no-such-service"] },
					{ end_user: "user_alice", services: ["stripe", "openrouter"] },
					{ end_user: "user_alice", services: ["<script>"] },
					{ end_user: "user_alice", extra: true },
				]) {
					const response = yield* send("POST", "/v1/connect_sessions", body)
					expect(response.status, JSON.stringify(body)).toBe(400)
				}
				const listed = yield* json<{ readonly data: ReadonlyArray<unknown> }>(
					yield* send("GET", "/v1/vaults?end_user=user_alice"),
				)
				expect(listed.data).toEqual([])
			}),
		)
	})
})

const PUBLIC = {}
const CSP =
	/^default-src 'none'; style-src 'sha256-([A-Za-z0-9+/=]+)'; form-action 'self'( https:\/\/app\.example\.com)?; frame-ancestors 'none'; base-uri 'none'$/u

const page = (send: Send, path: string, form?: URLSearchParams, headers = PUBLIC) =>
	Effect.gen(function* () {
		const method = form === undefined ? "GET" : "POST"
		const response = yield* send(method, path, form?.toString(), headers)
		const body = yield* Effect.promise(() => response.text())
		if (response.status !== 303) {
			expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8")
			const [, hash] = CSP.exec(response.headers.get("content-security-policy") ?? "") ?? []
			const style = body.split("<style>")[1]?.split("</style>")[0] ?? ""
			expect(hash).toBe(createHash("sha256").update(style).digest("base64"))
			expect(body.toLowerCase()).not.toContain("<script")
			expect(body).not.toMatch(/vault_|ws_|connect_(SECRET|WRONG)/u)
		}
		expect(response.headers.get("cache-control")).toBe("no-store")
		expect(response.headers.get("referrer-policy")).toBe("no-referrer")
		return { status: response.status, body, location: response.headers.get("location") }
	})

const credentials = (send: Send, vault: string) =>
	Effect.gen(function* () {
		const response = yield* send("GET", `/v1/vaults/${vault}/credentials`)
		const page = yield* json<{ readonly data: ReadonlyArray<{ readonly display_name: string }> }>(
			response,
		)
		return page.data.map(({ display_name }) => display_name)
	})

const minted = (claims: Parameters<typeof mintConnectToken>[0]) =>
	Effect.gen(function* () {
		const secret = yield* (yield* connectSigningSecret)()
		return yield* Effect.promise(() => mintConnectToken(claims, secret))
	}).pipe(
		Effect.provide([WebhookSigningMasterKeyTest, Mac.layerWebCrypto]),
		Effect.provide(SecureRandom.layerWebCrypto),
	)

describe("Connect pages", () => {
	it("lists the allowed services, or shows the form when one is allowed or chosen", async () => {
		await world((send) =>
			Effect.gen(function* () {
				const many = yield* created(send, {
					end_user: "user_alice",
					services: ["stripe", "meilisearch"],
				})
				const path = new URL(many.url).pathname
				const list = yield* page(send, path)
				expect(list.body).toContain('<a href="?service=meilisearch">Meilisearch</a>')
				const chosen = yield* page(send, `${path}?service=meilisearch`, undefined, {
					authorization: "Bearer not-a-key",
					[WORKSPACE_HEADER]: "ws_elsewhere",
				})
				expect(chosen.body).toContain('<input type="hidden" name="service" value="meilisearch">')
				expect(chosen.body).toContain('<input name="setting.host"')
				expect(chosen.body).toContain('<input type="hidden" name="credential" value="api_key">')
				expect(chosen.body.match(/type="password"/gu)).toHaveLength(1)
				const one = yield* created(send, { end_user: "user_alice", services: ["stripe"] })
				const only = yield* page(send, new URL(one.url).pathname)
				expect(only.body).toContain('<input type="hidden" name="service" value="stripe">')
				const any = yield* created(send, { end_user: "user_alice" })
				const all = yield* page(send, new URL(any.url).pathname)
				expect(all.body.match(/<li>/gu)?.length).toBeGreaterThan(100)
				expect(all.body).not.toContain("?service=openrouter")
			}),
		)
	})

	it("escapes what it reflects and refuses a service outside the link's list", async () => {
		await world((send) =>
			Effect.gen(function* () {
				const session = yield* created(send, {
					end_user: "user_alice",
					services: ["meilisearch"],
				})
				const path = new URL(session.url).pathname
				const script = '"><script>alert(1)</script>'
				for (const service of [script, "stripe", "no-such-service"]) {
					const shown = yield* page(send, `${path}?service=${encodeURIComponent(service)}`)
					expect(shown.status).toBe(404)
					expect(shown.body).not.toContain("alert")
					const sent = yield* page(
						send,
						path,
						new URLSearchParams({ service, credential: "api_key", token: TOKEN }),
					)
					expect(sent.status).toBe(404)
				}
				const refused = yield* page(
					send,
					path,
					new URLSearchParams({
						service: "meilisearch",
						credential: "api_key",
						"setting.host": script,
						token: WRONG,
					}),
				)
				expect(refused.status).toBe(400)
				expect(refused.body).toContain("&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;")
				expect(yield* credentials(send, session.vault_id)).toEqual([])
			}),
		)
	})

	it("checks a submitted key, saves it into the link's vault and sends the browser back", async () => {
		await world((send) =>
			Effect.gen(function* () {
				const session = yield* created(send, {
					end_user: "user_alice",
					services: ["stripe"],
					return_url: "https://app.example.com/done?step=2",
				})
				const path = new URL(session.url).pathname
				const form = (token: string, credential = "api_key") =>
					new URLSearchParams({ service: "stripe", credential, token })
				const bad = yield* page(send, path, form(WRONG))
				expect(bad.status).toBe(400)
				expect(bad.body).toContain("Invalid API key")
				expect((yield* page(send, path, form(TOKEN, "other_kind"))).status).toBe(400)
				expect((yield* page(send, path, form(""))).status).toBe(400)
				expect(yield* credentials(send, session.vault_id)).toEqual([])
				const saved = yield* page(send, path, form(TOKEN), {
					authorization: "Bearer not-a-key",
				})
				expect(saved).toMatchObject({
					status: 303,
					body: "",
					location: "https://app.example.com/done?step=2&status=connected&service=stripe",
				})
				expect(yield* credentials(send, session.vault_id)).toEqual(["Stripe (acct_fixture)"])
				const plain = yield* created(send, { vault_id: session.vault_id, services: ["stripe"] })
				const done = yield* page(send, new URL(plain.url).pathname, form(TOKEN))
				expect(done.body).toContain("Stripe is connected.")
				expect((yield* send("POST", path, { token: TOKEN }, PUBLIC)).status).toBe(415)
				expect((yield* page(send, path, form("x".repeat(17_000)))).status).toBe(413)
			}),
		)
	})

	it("refuses a tampered, expired or misdirected link without saying why", async () => {
		await world((send) =>
			Effect.gen(function* () {
				const session = yield* created(send, { end_user: "user_alice", services: ["stripe"] })
				const other = yield* json<{ readonly id: string }>(
					yield* send("POST", "/v1/workspaces", { name: "Other" }),
				)
				const claims = {
					workspace_id: WorkspaceId.make("ws_default"),
					vault_id: VaultId.make(session.vault_id),
					services: ["stripe"],
					return_url: null,
					exp: Math.floor((yield* Clock.currentTimeMillis) / 1000) + 600,
				}
				const [payload = "", signature = ""] = session.token.split(".")
				const widened = Buffer.from(JSON.stringify({ ...claims, services: null })).toString(
					"base64url",
				)
				const form = new URLSearchParams({ service: "stripe", credential: "api_key", token: TOKEN })
				const refusals: Array<readonly [string, number]> = [
					[`${payload}.${signature.slice(0, -2)}AA`, 401],
					[`cns_tok_${widened}.${signature}`, 401],
					[yield* minted({ ...claims, exp: claims.exp - 601 }), 410],
					[yield* minted({ ...claims, workspace_id: WorkspaceId.make(other.id) }), 410],
					[yield* minted({ ...claims, vault_id: VaultId.make("vault_absent") }), 410],
				]
				const bodies = new Set<string>()
				for (const [token, status] of refusals) {
					const shown = yield* page(send, `/v1/connect/${token}`)
					const sent = yield* page(send, `/v1/connect/${token}`, form)
					expect([shown.status, sent.status], token).toEqual([status, status])
					bodies.add(shown.body).add(sent.body)
				}
				expect(bodies.size).toBe(1)
				const valid = yield* minted(claims)
				expect((yield* page(send, `/v1/connect/${valid}`)).status).toBe(200)
				expect((yield* send("POST", `/v1/vaults/${session.vault_id}/archive`)).status).toBe(200)
				expect((yield* page(send, `/v1/connect/${valid}`, form)).status).toBe(410)
				expect(yield* credentials(send, session.vault_id)).toEqual([])
			}),
		)
	})
})
