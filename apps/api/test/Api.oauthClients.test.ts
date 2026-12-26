import { WORKSPACE_HEADER } from "@checkfu/sdk/Schemas"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { OAuthClientRegistry } from "../src/Connection/OAuthClientRegistry.ts"
import { makeApiHandler } from "../src/Http/Router.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"
import { makeOAuthClientTestStore } from "./helpers/OAuthClientTestStore.ts"

const SECRET = "oauth-client-SECRET-do-not-leak-5d1e"
const ROTATED = "oauth-client-ROTATED-do-not-leak-a07b"
const CALLBACK = /^http:\/\/localhost\/connect\/callback\/[a-f0-9]{64}$/u
const ids = (page: { readonly data: ReadonlyArray<{ readonly id: string }> }) =>
	page.data.map(({ id }) => id)

type Call = (
	method: string,
	path: string,
	payload?: unknown,
	headers?: Record<string, string>,
) => Effect.Effect<{ readonly status: number; readonly body: any }>

const world = async <A, E>(body: (call: Call) => Effect.Effect<A, E>) => {
	const store = makeOAuthClientTestStore()
	const transcript: Array<string> = []
	const base = makePiDurableTestLayer(async (model) =>
		makeAssistantReply(model, null, "unused", 1, 1),
	)
	const layer = base.layer.pipe(
		Layer.provideMerge(Layer.succeed(OAuthClientRegistry, store.registry)),
	)
	try {
		const result = await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch: apiFetch } = yield* makeApiHandler
				return yield* body((method, path, payload, headers) =>
					Effect.gen(function* () {
						const response = yield* sendRequest(apiFetch, {
							method,
							path,
							headers: { ...AUTH_HEADERS, ...headers },
							...(payload === undefined ? {} : { body: payload }),
						})
						const text = yield* Effect.promise(() => response.text())
						transcript.push(text)
						return { status: response.status, body: text.length === 0 ? null : JSON.parse(text) }
					}),
				)
			}).pipe(Effect.scoped, Effect.provide(layer)),
		)
		return { result, transcript, rows: store.rows() }
	} finally {
		await base.closeAll()
		store.close()
	}
}

describe("OAuth clients", () => {
	it("registers one client per service, never returns its secret, and rotates it", async () => {
		const { result, transcript, rows } = await world((call) =>
			Effect.gen(function* () {
				const created = yield* call("POST", "/v1/oauth_clients", {
					service: "github",
					client_id: "Iv1.fixture",
					client_secret: SECRET,
					scopes: ["repo", "read:user"],
					display_name: "Acme GitHub app",
					metadata: { team: "growth" },
				})
				expect(created.status).toBe(201)
				expect(created.body).toMatchObject({
					type: "oauth_client",
					service: "github",
					client_id: "Iv1.fixture",
					settings: {},
					scopes: ["repo", "read:user"],
					display_name: "Acme GitHub app",
					metadata: { team: "growth" },
				})
				expect(created.body.id).toMatch(/^oac_[0-9a-f]{32}$/u)
				expect(created.body.redirect_uri).toMatch(CALLBACK)
				expect(Object.keys(created.body)).not.toContain("client_secret")
				const id = created.body.id as string
				const second = yield* call("POST", "/v1/oauth_clients", {
					service: "github",
					client_id: "Iv1.other",
					client_secret: SECRET,
				})
				expect(second.status).toBe(409)
				expect(second.body.error.message).toContain(id)
				const other = yield* call("POST", "/v1/oauth_clients", {
					service: "asana",
					client_id: "asana-client",
					client_secret: SECRET,
				})
				expect(other.status).toBe(201)
				const all = yield* call("GET", "/v1/oauth_clients?limit=1")
				expect(ids(all.body)).toEqual([other.body.id])
				const next = yield* call(
					"GET",
					`/v1/oauth_clients?limit=1&page=${encodeURIComponent(all.body.next_page)}`,
				)
				expect(next.body).toMatchObject({ data: [{ id }], next_page: null })
				const filtered = yield* call("GET", "/v1/oauth_clients?service=github")
				expect(ids(filtered.body)).toEqual([id])
				const rotated = yield* call("POST", `/v1/oauth_clients/${id}`, {
					client_secret: ROTATED,
					scopes: null,
					metadata: { team: null, owner: "platform" },
				})
				expect(rotated.status).toBe(200)
				expect(rotated.body).toMatchObject({ id, scopes: null, metadata: { owner: "platform" } })
				expect((yield* call("GET", `/v1/oauth_clients/${id}`)).body).toEqual(rotated.body)
				expect((yield* call("POST", `/v1/oauth_clients/${id}`, { service: "gitlab" })).status).toBe(
					400,
				)
				expect((yield* call("DELETE", `/v1/oauth_clients/${id}`)).body).toEqual({
					id,
					type: "oauth_client_deleted",
				})
				expect((yield* call("DELETE", `/v1/oauth_clients/${id}`)).status).toBe(200)
				expect((yield* call("GET", `/v1/oauth_clients/${id}`)).status).toBe(404)
				expect((yield* call("POST", `/v1/oauth_clients/${id}`, { display_name: "x" })).status).toBe(
					404,
				)
				const again = yield* call("POST", "/v1/oauth_clients", {
					service: "github",
					client_id: "Iv1.again",
					client_secret: SECRET,
				})
				expect(again.status).toBe(201)
				expect(again.body.id).not.toBe(id)
				return id
			}),
		)
		const text = transcript.join("\n") + JSON.stringify(rows)
		expect(text).not.toContain(SECRET)
		expect(text).not.toContain(ROTATED)
		expect(rows.find((row) => "id" in row && row.id === result)).toMatchObject({
			active: 0,
			secret: null,
		})
	})

	it("replays an Idempotency-Key and keeps clients to their workspace", async () => {
		await world((call) =>
			Effect.gen(function* () {
				const body = { service: "github", client_id: "Iv1.fixture", client_secret: SECRET }
				const key = { "idempotency-key": "oauth-client-1" }
				const first = yield* call("POST", "/v1/oauth_clients", body, key)
				const replay = yield* call("POST", "/v1/oauth_clients", body, key)
				expect(first.status).toBe(201)
				expect(replay.body).toEqual(first.body)
				const changed = yield* call(
					"POST",
					"/v1/oauth_clients",
					{ ...body, client_secret: ROTATED },
					key,
				)
				expect(changed.status).toBe(409)
				const workspace = yield* call("POST", "/v1/workspaces", { name: "Other" })
				const elsewhere = { [WORKSPACE_HEADER]: workspace.body.id }
				expect(
					(yield* call("GET", `/v1/oauth_clients/${first.body.id}`, undefined, elsewhere)).status,
				).toBe(404)
				expect((yield* call("GET", "/v1/oauth_clients", undefined, elsewhere)).body.data).toEqual(
					[],
				)
				const theirs = yield* call("POST", "/v1/oauth_clients", body, elsewhere)
				expect(theirs.status).toBe(201)
				expect(
					(yield* call("DELETE", `/v1/oauth_clients/${first.body.id}`, undefined, elsewhere))
						.status,
				).toBe(404)
				expect((yield* call("DELETE", `/v1/oauth_clients/${first.body.id}`)).status).toBe(200)
				expect((yield* call("DELETE", `/v1/oauth_clients/${first.body.id}`)).status).toBe(200)
				const audit = yield* call("GET", "/v1/audit?limit=100")
				const records = audit.body.data as ReadonlyArray<{
					readonly action: string
					readonly resource_id: string
					readonly detail: unknown
				}>
				expect(
					records
						.filter(({ resource_id }) => resource_id === first.body.id)
						.map(({ action, detail }) => ({ action, detail }))
						.toReversed(),
				).toEqual([
					{
						action: "oauth_client.created",
						detail: { service: "github", client_id: "Iv1.fixture" },
					},
					{ action: "oauth_client.deleted", detail: {} },
				])
				expect(JSON.stringify(audit.body)).not.toContain(SECRET)
			}),
		)
	})

	it("registers a client for a service an end user can only sign in to", async () => {
		await world((call) =>
			Effect.gen(function* () {
				const created = yield* call("POST", "/v1/oauth_clients", {
					service: "google-calendar",
					client_id: "calendar-client",
					client_secret: SECRET,
				})
				expect(created.status, JSON.stringify(created.body)).toBe(201)
				expect(created.body).toMatchObject({ service: "google-calendar", settings: {} })
				expect(created.body.redirect_uri).toMatch(CALLBACK)
				const rotated = yield* call("POST", `/v1/oauth_clients/${created.body.id}`, {
					client_secret: ROTATED,
				})
				expect(rotated.status).toBe(200)
				const unset = yield* call("POST", `/v1/oauth_clients/${created.body.id}`, {
					settings: { host: "x" },
				})
				expect(unset.status).toBe(400)
				expect(unset.body.error.message).toContain("no setting host")
			}),
		)
	})

	it("refuses services and settings without an OAuth sign-in it can run", async () => {
		await world((call) =>
			Effect.gen(function* () {
				const refusals: ReadonlyArray<readonly [unknown, string]> = [
					[{ service: "no-such-service", client_id: "c", client_secret: SECRET }, "not a catalog"],
					[
						{ service: "stripe", client_id: "c", client_secret: SECRET },
						"Stripe has no OAuth sign-in Checkfu can run.",
					],
					[
						{ service: "zendesk", client_id: "c", client_secret: SECRET },
						"Zendesk needs these settings for its OAuth sign-in: subdomain.",
					],
					[{ service: "github", client_id: "c" }, "needs the client_secret"],
					[{ service: "firecrawl", client_id: "c", client_secret: SECRET }, "public client"],
					[
						{ service: "github", client_id: "c", client_secret: SECRET, settings: { host: "x" } },
						"no setting host",
					],
					[
						{
							service: "gitlab",
							client_id: "c",
							client_secret: SECRET,
							settings: { host: "https://gitlab.example.com/" },
						},
						"as a host name only",
					],
				]
				for (const [body, message] of refusals) {
					const response = yield* call("POST", "/v1/oauth_clients", body)
					expect(response.status, JSON.stringify(body)).toBe(400)
					expect(response.body.error.message).toContain(message)
				}
				for (const body of [
					{ service: "github", client_id: "c", client_secret: "short" },
					{ service: "github", client_id: "c", client_secret: SECRET, scopes: ["repo user"] },
					{ service: "github", client_id: "c", client_secret: SECRET, scopes: ["a,b"] },
					{ service: "github", client_id: "", client_secret: SECRET },
				]) {
					expect(
						(yield* call("POST", "/v1/oauth_clients", body)).status,
						JSON.stringify(body),
					).toBe(400)
				}
				const created = yield* call("POST", "/v1/oauth_clients", {
					service: "firecrawl",
					client_id: "public-client",
				})
				expect(created.status).toBe(201)
				expect((yield* call("GET", "/v1/oauth_clients")).body.data).toHaveLength(1)
			}),
		)
	})
})
