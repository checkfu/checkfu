import { createHash } from "node:crypto"
import { VaultId } from "@checkfu/domain/Vault"
import { WORKSPACE_HEADER, WorkspaceId } from "@checkfu/sdk/Schemas"
import { describe, expect, it } from "@effect/vitest"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { vi } from "vitest"
import { mintConnectToken } from "../src/Connection/ConnectToken.ts"
import { makeApiHandler } from "../src/Http/Router.ts"
import { CatalogCredentialNetwork } from "../src/Http/VaultsHandlers.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"
import { makeVaultsTestLayer } from "./helpers/VaultsHarness.ts"
import { TokenSigning, TokenSigningTest } from "../src/Session/TokenSigning.ts"

const TOKEN = "connect_SECRET_do_not_leak_4f9a"
const NEXT = "connect_SECRET_do_not_leak_b802"
const WRONG = "connect_WRONG_do_not_leak_77c1"

interface ConnectSession {
	readonly url: string
	readonly expires_at: string
}

const service = vi.fn<typeof fetch>(async (input) =>
	[TOKEN, NEXT].some(
		(token) => new Request(input).headers.get("authorization") === "Bearer " + token,
	)
		? Response.json({ ok: true, object: "account", id: "acct_fixture", user: "ana", team: "acme" })
		: Response.json({ error: { message: "Invalid API key " + WRONG } }, { status: 401 }),
)

type Send = (
	method: string,
	path: string,
	payload?: unknown,
	headers?: Record<string, string>,
) => Effect.Effect<Response>

const world = async <A, E>(
	body: (
		send: Send,
		secretOf: ReturnType<typeof makeVaultsTestLayer>["secretOf"],
	) => Effect.Effect<A, E>,
): Promise<A> => {
	const vaults = makeVaultsTestLayer()
	const base = makePiDurableTestLayer(
		async (model) => makeAssistantReply(model, null, "unused", 1, 1),
		{ vaults: vaults.layer },
	)
	try {
		return await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch: apiFetch } = yield* makeApiHandler.pipe(
					Effect.provideService(CatalogCredentialNetwork, service),
				)
				return yield* body(
					(method, path, payload, headers = AUTH_HEADERS) =>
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
					vaults.secretOf,
				)
			}).pipe(Effect.scoped, Effect.provide(base.layer)),
		)
	} finally {
		await base.closeAll()
	}
}

const json = <A>(response: Response) => Effect.promise(() => response.json() as Promise<A>)

const vaultOf = (send: Send, headers?: Record<string, string>) =>
	Effect.gen(function* () {
		const response = yield* send("POST", "/v1/vaults", { display_name: "Keys" }, headers)
		return (yield* json<{ readonly id: string }>(response)).id
	})

const created = (send: Send, vault: string, body: unknown = {}) =>
	Effect.gen(function* () {
		const response = yield* send("POST", `/v1/vaults/${vault}/connect_sessions`, body)
		expect(response.status).toBe(201)
		return yield* json<ConnectSession>(response)
	})

const pathOf = ({ url }: ConnectSession) => new URL(url).pathname
const tokenOf = (session: ConnectSession) => pathOf(session).slice("/connect/".length)

const decodeClaims = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject))
const claimsOf = (session: ConnectSession) =>
	decodeClaims(
		Buffer.from(
			tokenOf(session).slice("cns_tok_".length).split(".")[0] ?? "",
			"base64url",
		).toString(),
	)

describe("Vault connect sessions", () => {
	it("creates a link that names only its page and when it expires", async () => {
		await world((send) =>
			Effect.gen(function* () {
				const vault = yield* vaultOf(send)
				const route = `/v1/vaults/${vault}/connect_sessions`
				expect((yield* send("POST", route, {}, {})).status).toBe(401)
				const before = yield* Clock.currentTimeMillis
				const first = yield* created(send, vault)
				expect(Object.keys(first).toSorted()).toEqual(["expires_at", "type", "url"])
				expect(first).toMatchObject({ type: "vault_connect_session" })
				expect(first.url).toMatch(/^http:\/\/localhost\/connect\/cns_tok_[\w-]+\.[\w-]+$/u)
				const lifetime = Date.parse(first.expires_at) - before
				expect(lifetime).toBeGreaterThan(898_000)
				expect(lifetime).toBeLessThan(960_000)
				const second = yield* created(send, vault, {
					services: ["stripe", "meilisearch", "stripe"],
					return_url: "https://app.example.com/done?step=2",
					expires_in_seconds: 60,
				})
				expect(claimsOf(second)).toEqual({
					workspace_id: "ws_default",
					vault_id: vault,
					services: ["stripe", "meilisearch"],
					return_url: "https://app.example.com/done?step=2",
					exp: Math.floor(Date.parse(second.expires_at) / 1000),
				})
				expect(claimsOf(first)).toMatchObject({ services: null, return_url: null })
			}),
		)
	})

	it("creates a link in the vault's workspace only, while the vault takes credentials", async () => {
		await world((send) =>
			Effect.gen(function* () {
				const vault = yield* vaultOf(send)
				const route = `/v1/vaults/${vault}/connect_sessions`
				const other = yield* json<{ readonly id: string }>(
					yield* send("POST", "/v1/workspaces", { name: "Other" }),
				)
				const elsewhere = { ...AUTH_HEADERS, [WORKSPACE_HEADER]: other.id }
				expect((yield* send("POST", route, {}, elsewhere)).status).toBe(404)
				const theirs = yield* vaultOf(send, elsewhere)
				const scoped = yield* send("POST", `/v1/vaults/${theirs}/connect_sessions`, {}, elsewhere)
				expect(claimsOf(yield* json<ConnectSession>(scoped))).toMatchObject({
					workspace_id: other.id,
					vault_id: theirs,
				})
				expect((yield* send("POST", `/v1/vaults/${vault}/archive`)).status).toBe(200)
				expect((yield* send("POST", route, {})).status).toBe(409)
				expect((yield* send("POST", "/v1/vaults/vault_absent/connect_sessions", {})).status).toBe(
					404,
				)
				expect((yield* send("POST", "/v1/connect_sessions", { vault_id: vault })).status).toBe(404)
			}),
		)
	})

	it("refuses a request it cannot turn into a safe link", async () => {
		await world((send) =>
			Effect.gen(function* () {
				const vault = yield* vaultOf(send)
				for (const body of [
					{ return_url: "http://app.example.com/done" },
					{ return_url: "https://localhost/done" },
					{ return_url: "https://app.example.com/done#part" },
					{ return_url: "javascript:alert(1)" },
					{ expires_in_seconds: 59 },
					{ expires_in_seconds: 3601 },
					{ expires_in: 60 },
					{ services: [] },
					{ services: ["no-such-service"] },
					{ services: ["stripe", "openrouter"] },
					{ services: ["<script>"] },
					{ end_user: "user_alice" },
					{ vault_id: vault },
				]) {
					const response = yield* send("POST", `/v1/vaults/${vault}/connect_sessions`, body)
					expect(response.status, JSON.stringify(body)).toBe(400)
				}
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

const stored = (send: Send, vault: string) =>
	Effect.gen(function* () {
		const response = yield* send("GET", `/v1/vaults/${vault}/credentials`)
		const page = yield* json<{
			readonly data: ReadonlyArray<{ readonly id: string; readonly display_name: string }>
		}>(response)
		return page.data
	})
const credentials = (send: Send, vault: string) =>
	Effect.map(stored(send, vault), (data) => data.map(({ display_name }) => display_name))

const minted = (claims: Parameters<typeof mintConnectToken>[0]) =>
	Effect.gen(function* () {
		const keys = yield* (yield* TokenSigning)("connect")
		return yield* Effect.promise(() => mintConnectToken(claims, keys))
	}).pipe(Effect.provide(TokenSigningTest))

describe("Connect pages", () => {
	it("lists the allowed services, or shows the form when one is allowed or chosen", async () => {
		await world((send) =>
			Effect.gen(function* () {
				const vault = yield* vaultOf(send)
				const path = pathOf(yield* created(send, vault, { services: ["stripe", "meilisearch"] }))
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
				const one = yield* created(send, vault, { services: ["stripe"] })
				const only = yield* page(send, pathOf(one))
				expect(only.body).toContain('<input type="hidden" name="service" value="stripe">')
				const all = yield* page(send, pathOf(yield* created(send, vault)))
				expect(all.body.match(/<li>/gu)?.length).toBeGreaterThan(100)
				expect(all.body).not.toContain("?service=openrouter")
			}),
		)
	})

	it("escapes what it reflects and refuses a service outside the link's list", async () => {
		await world((send) =>
			Effect.gen(function* () {
				const vault = yield* vaultOf(send)
				const path = pathOf(yield* created(send, vault, { services: ["meilisearch"] }))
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
				expect(yield* credentials(send, vault)).toEqual([])
			}),
		)
	})

	it("checks a submitted key, saves it into the link's vault and sends the browser back", async () => {
		await world((send) =>
			Effect.gen(function* () {
				const vault = yield* vaultOf(send)
				const path = pathOf(
					yield* created(send, vault, {
						services: ["stripe"],
						return_url: "https://app.example.com/done?step=2",
					}),
				)
				const form = (token: string, credential = "api_key") =>
					new URLSearchParams({ service: "stripe", credential, token })
				const bad = yield* page(send, path, form(WRONG))
				expect(bad.status).toBe(400)
				expect(bad.body).toContain("Invalid API key")
				expect(bad.body).toContain("step=2&amp;status=cancelled&amp;service=stripe")
				expect((yield* page(send, path, form(TOKEN, "other_kind"))).status).toBe(400)
				expect((yield* page(send, path, form(""))).status).toBe(400)
				expect(yield* credentials(send, vault)).toEqual([])
				const saved = yield* page(send, path, form(TOKEN), {
					authorization: "Bearer not-a-key",
				})
				expect(saved).toMatchObject({
					status: 303,
					body: "",
					location: `https://app.example.com/done?step=2&status=connected&service=stripe&vault_id=${vault}&credential_id=${(yield* stored(send, vault))[0]?.id}`,
				})
				expect(yield* credentials(send, vault)).toEqual(["Stripe (acct_fixture)"])
				const plain = yield* created(send, vault, { services: ["stripe"] })
				const done = yield* page(send, pathOf(plain), form(TOKEN))
				expect(done.body).toContain("Stripe is connected.")
				expect((yield* send("POST", path, { token: TOKEN }, PUBLIC)).status).toBe(415)
				expect((yield* page(send, path, form("x".repeat(17_000)))).status).toBe(413)
			}),
		)
	})

	it("replaces the vault's key when a person connects the same service again", async () => {
		await world((send, secretOf) =>
			Effect.gen(function* () {
				const made = (path: string, body: unknown) =>
					Effect.gen(function* () {
						const response = yield* send("POST", path, body)
						expect(response.status).toBe(201)
						return (yield* json<{ readonly id: string }>(response)).id
					})
				const connect = (vault: string, token: string) =>
					Effect.gen(function* () {
						const path = pathOf(yield* created(send, vault, { services: ["stripe"] }))
						return yield* page(
							send,
							path,
							new URLSearchParams({ service: "stripe", credential: "api_key", token }),
						)
					})
				const agent = yield* made("/v1/agents", {
					name: "Billing",
					model: "gpt-4o-mini",
					tools: [
						{
							type: "openapi_toolset",
							name: "stripe",
							document: {
								openapi: "3.1.0",
								info: { title: "Stripe", version: "1" },
								servers: [{ url: "https://api.stripe.com/v1" }],
								paths: {
									"/account": {
										get: { operationId: "account", responses: { "200": { description: "ok" } } },
									},
								},
							},
						},
					],
				})
				const environment = yield* made("/v1/environments", { name: "default" })
				const session = (vault: string) =>
					send("POST", "/v1/sessions", {
						agent,
						environment_id: environment,
						vault_ids: [vault],
					})
				const vault = yield* vaultOf(send)
				expect((yield* connect(vault, TOKEN)).status).toBe(200)
				const [first] = yield* stored(send, vault)
				const id = first?.id ?? ""
				expect(secretOf(id)).toBe(TOKEN)
				expect((yield* session(vault)).status).toBe(201)
				expect((yield* connect(vault, NEXT)).status).toBe(200)
				expect((yield* stored(send, vault)).map((credential) => credential.id)).toEqual([id])
				expect(secretOf(id)).toBe(NEXT)
				expect((yield* session(vault)).status).toBe(201)

				const twice = yield* Effect.all([connect(vault, TOKEN), connect(vault, NEXT)], {
					concurrency: "unbounded",
				})
				expect(twice.map(({ status }) => status)).toEqual([200, 200])
				expect(yield* stored(send, vault)).toHaveLength(1)
				const fresh = yield* vaultOf(send)
				yield* Effect.all([connect(fresh, TOKEN), connect(fresh, NEXT)], {
					concurrency: "unbounded",
				})
				expect(yield* stored(send, fresh)).toHaveLength(1)
			}),
		)
	})

	it("replaces no key while the vault holds several for the service, and names them", async () => {
		await world((send, secretOf) =>
			Effect.gen(function* () {
				const vault = yield* vaultOf(send)
				const direct = (token: string) =>
					send("POST", `/v1/vaults/${vault}/catalog_credentials`, {
						service: "stripe",
						credential: "api_key",
						token,
					})
				expect((yield* direct(TOKEN)).status).toBe(201)
				expect((yield* direct(TOKEN)).status).toBe(201)
				const held = (yield* stored(send, vault)).map(({ id }) => id)
				expect(held).toHaveLength(2)
				const path = pathOf(yield* created(send, vault, { services: ["stripe"] }))
				const refused = yield* page(
					send,
					path,
					new URLSearchParams({ service: "stripe", credential: "api_key", token: NEXT }),
				)
				expect(refused.status).toBe(409)
				for (const id of held) {
					expect(refused.body).toContain(id)
					expect(secretOf(id)).toBe(TOKEN)
				}
				expect((yield* stored(send, vault)).map(({ id }) => id)).toEqual(held)
			}),
		)
	})

	it("leaves a key alone that was entered by hand, or is another of the service's kinds", async () => {
		await world((send, secretOf) =>
			Effect.gen(function* () {
				const connect = (vault: string, service: string, credential: string, token: string) =>
					Effect.gen(function* () {
						const path = pathOf(yield* created(send, vault, { services: [service] }))
						const form = new URLSearchParams({ service, credential, token })
						expect((yield* page(send, path, form)).status).toBe(200)
						return (yield* stored(send, vault)).map(({ id }) => id)
					})
				const byHand = yield* vaultOf(send)
				const entered = yield* send("POST", `/v1/vaults/${byHand}/credentials`, {
					auth: {
						type: "static_secret",
						scope: { match: "prefix", targets: ["https://api.stripe.com/"] },
						send: { type: "header", name: "Authorization", value: "Bearer {token}" },
						token: TOKEN,
					},
				})
				expect(entered.status).toBe(201)
				const { id } = yield* json<{ readonly id: string }>(entered)
				const both = yield* connect(byHand, "stripe", "api_key", NEXT)
				expect(both).toHaveLength(2)
				expect(secretOf(id)).toBe(TOKEN)
				expect(yield* connect(byHand, "stripe", "api_key", TOKEN)).toEqual(both)

				const kinds = yield* vaultOf(send)
				const [bot] = yield* connect(kinds, "slack", "bot_token", TOKEN)
				expect(yield* connect(kinds, "slack", "token", NEXT)).toHaveLength(2)
				expect(secretOf(bot ?? "")).toBe(TOKEN)
				expect(yield* connect(kinds, "slack", "bot_token", NEXT)).toHaveLength(2)
				expect(secretOf(bot ?? "")).toBe(NEXT)
			}),
		)
	})

	it("refuses the page and its form while the workspace is paused", async () => {
		await world((send) =>
			Effect.gen(function* () {
				const vault = yield* vaultOf(send)
				const path = pathOf(yield* created(send, vault, { services: ["stripe"] }))
				const form = new URLSearchParams({ service: "stripe", credential: "api_key", token: TOKEN })
				const admission = (new_work: string) =>
					send("POST", "/v1/workspaces/ws_default", { admission: { new_work } })
				expect((yield* admission("paused")).status).toBe(200)
				const shown = yield* page(send, path)
				const sent = yield* page(send, path, form)
				expect([shown.status, sent.status]).toEqual([409, 409])
				expect(shown.body).toContain("workspace_paused")
				expect(yield* credentials(send, vault)).toEqual([])
				expect((yield* admission("allowed")).status).toBe(200)
				expect((yield* page(send, path, form)).status).toBe(200)
				expect(yield* credentials(send, vault)).toEqual(["Stripe (acct_fixture)"])
			}),
		)
	})

	it("refuses a tampered, expired or misdirected link without saying why", async () => {
		await world((send) =>
			Effect.gen(function* () {
				const vault = yield* vaultOf(send)
				const session = yield* created(send, vault, { services: ["stripe"] })
				const other = yield* json<{ readonly id: string }>(
					yield* send("POST", "/v1/workspaces", { name: "Other" }),
				)
				const claims = {
					workspace_id: WorkspaceId.make("ws_default"),
					vault_id: VaultId.make(vault),
					services: ["stripe"],
					return_url: null,
					exp: Math.floor((yield* Clock.currentTimeMillis) / 1000) + 600,
				}
				const [payload = "", signature = ""] = tokenOf(session).split(".")
				const widened = Buffer.from(JSON.stringify({ ...claims, services: null })).toString(
					"base64url",
				)
				const form = new URLSearchParams({ service: "stripe", credential: "api_key", token: TOKEN })
				const refusals: Array<readonly [string, number]> = [
					[`${payload}.${signature.startsWith("A") ? "B" : "A"}${signature.slice(1)}`, 401],
					[`cns_tok_${widened}.${signature}`, 401],
					[yield* minted({ ...claims, exp: claims.exp - 601 }), 410],
					[yield* minted({ ...claims, workspace_id: WorkspaceId.make(other.id) }), 410],
					[yield* minted({ ...claims, vault_id: VaultId.make("vault_absent") }), 410],
				]
				const bodies = new Set<string>()
				for (const [token, status] of refusals) {
					const shown = yield* page(send, `/connect/${token}`)
					const sent = yield* page(send, `/connect/${token}`, form)
					expect([shown.status, sent.status], token).toEqual([status, status])
					bodies.add(shown.body).add(sent.body)
				}
				expect(bodies.size).toBe(1)
				const valid = yield* minted(claims)
				expect((yield* page(send, `/connect/${valid}`)).status).toBe(200)
				expect((yield* send("POST", `/v1/vaults/${vault}/archive`)).status).toBe(200)
				expect((yield* page(send, `/connect/${valid}`, form)).status).toBe(410)
				expect(yield* credentials(send, vault)).toEqual([])
			}),
		)
	})
})
