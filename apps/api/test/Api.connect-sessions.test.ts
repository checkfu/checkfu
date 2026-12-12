import { WORKSPACE_HEADER } from "@checkfu/sdk/Schemas"
import { describe, expect, it } from "@effect/vitest"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { vi } from "vitest"
import { makeApiHandler } from "../src/Http/Router.ts"
import { CatalogCredentialNetwork } from "../src/Http/VaultsHandlers.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"
import { makeVaultsTestLayer } from "./helpers/VaultsHarness.ts"

const TOKEN = "connect_SECRET_do_not_leak_4f9a"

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
		: Response.json({ error: { message: "Invalid API key" } }, { status: 401 }),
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
						headers,
						...(payload === undefined ? {} : { body: payload }),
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
