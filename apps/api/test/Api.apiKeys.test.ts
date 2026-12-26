import type { ApiCalls } from "../src/ApiCalls.ts"
import type * as SecureRandom from "effect/crypto/SecureRandom"
import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import { describe, expect, it, vi } from "@effect/vitest"
import * as Clock from "effect/Clock"
import * as Digest from "effect/crypto/Digest"
import * as Mac from "effect/crypto/Mac"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as HttpApi from "effect/http-api/HttpApi"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import * as Struct from "effect/Struct"
import { CheckfuApi } from "../src/Http/Api.ts"
import {
	dashboardSession,
	AuthenticationLive,
	NamedApiKeysEnabled,
} from "../src/Http/ApiKeyAuth.ts"
import { FailedKeyLimiter } from "../src/Http/FailedAuthentication.ts"
import { ProjectHandlersLive, makeApiHandler, makeApiHandlerFor } from "../src/Http/Router.ts"
import { WorkspaceContext, WorkspaceScopeLive } from "../src/Http/WorkspaceContext.ts"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import {
	AUTH_HEADERS,
	TEST_API_KEY,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

const ApiKeyJson = Schema.Struct({
	id: Schema.String,
	type: Schema.Literal("api_key"),
	name: Schema.String,
	hint: Schema.String,
	status: Schema.Literals(["active", "archived"]),
	created_at: Schema.String,
	archived_at: Schema.NullOr(Schema.String),
	last_used_at: Schema.NullOr(Schema.String),
	expires_at: Schema.NullOr(Schema.String),
	scopes: Schema.NullOr(Schema.Array(Schema.String)),
	secret: Schema.optionalKey(Schema.String),
})

const ListApiKeysJson = Schema.Struct({
	data: Schema.Array(ApiKeyJson),
	next_page: Schema.NullOr(Schema.String),
})

const ErrorJson = Schema.Struct({
	error: Schema.Struct({
		type: Schema.String,
		message: Schema.String,
		code: Schema.optionalKey(Schema.String),
	}),
})

const decodeKey = Schema.decodeUnknownSync(ApiKeyJson)
const decodeList = Schema.decodeUnknownSync(ListApiKeysJson)
const decodeError = Schema.decodeUnknownSync(ErrorJson)

const bearer = (secret: string) => ({ authorization: `Bearer ${secret}` })

const run = async <A, E>(
	body: (
		call: (
			method: string,
			path: string,
			payload?: unknown,
			headers?: Readonly<Record<string, string>>,
		) => Effect.Effect<{ readonly status: number; readonly body: unknown }>,
		tenants: TenantClient["Service"],
		dashboard: (
			command: Parameters<typeof dashboardSession>[0],
		) => Effect.Effect<typeof ApiCalls.dashboardSession.result.Type>,
	) => Effect.Effect<A, E>,
	wrapLayer?: Layer.Layer<TenantClient, never, TenantClient>,
): Promise<A> => {
	const base = makePiDurableTestLayer(async (model) =>
		makeAssistantReply(model, null, "unused", 1, 1),
	)
	const layer = wrapLayer === undefined ? base.layer : Layer.provideMerge(wrapLayer, base.layer)
	try {
		return await Effect.runPromise(
			Effect.gen(function* () {
				const tenants = yield* TenantClient
				const { fetch: apiFetch } = yield* makeApiHandler
				const context = yield* Effect.context<
					TenantClient | Digest.Digest | Mac.Mac | SecureRandom.SecureRandom
				>()
				return yield* body(
					(method, path, payload, headers = AUTH_HEADERS) =>
						Effect.gen(function* () {
							const res = yield* sendRequest(apiFetch, {
								method,
								path,
								...(payload === undefined ? {} : { body: payload }),
								headers: { ...headers },
							})
							return { status: res.status, body: yield* Effect.promise(() => res.json()) }
						}),
					tenants,
					(command) => dashboardSession(command).pipe(Effect.provide(context)),
				)
			}).pipe(Effect.scoped, Effect.provide(layer)),
		)
	} finally {
		await base.closeAll()
	}
}

describe("Named API keys", () => {
	it("redeems a workspace invitation once and never returns its token on list", async () => {
		await run((call) =>
			Effect.gen(function* () {
				const path = "/v1/workspaces/ws_default/invites"
				expect(yield* call("GET", path)).toMatchObject({ status: 200, body: { data: [] } })
				const accept = (token: string) => call("POST", "/v1/invites/accept", { token }, {})
				const invite = { identifier: "New@example.test", role: "viewer" }
				const created = yield* call("POST", path, invite)
				expect(created.status).toBe(201)
				const { token, accept_url } = created.body as { token: string; accept_url: string }
				const url = new URL(accept_url)
				expect(url.hash).toBe("#" + token)
				expect(url.pathname).toBe("/v1/invites/accept")
				const listed = yield* call("GET", path)
				expect(listed.body).toMatchObject({
					data: [{ identifier: "new@example.test", role: "viewer" }],
				})
				expect(JSON.stringify(listed.body)).not.toContain(token)
				expect((yield* call("POST", path, invite)).status).toBe(409)
				const answers = yield* Effect.all([accept(token), accept(token)], {
					concurrency: "unbounded",
				})
				expect(answers.map((a) => a.status).sort((a, b) => a - b)).toEqual([201, 404])
				const result = answers.find((a) => a.status === 201)?.body as {
					member: { id: string }
					api_key: unknown
				}
				const key = decodeKey(result.api_key)
				expect(result.member).toMatchObject({ identifier: "new@example.test", role: "viewer" })
				expect(result.api_key).toMatchObject({
					workspace_id: "ws_default",
					member_id: result.member.id,
				})
				expect((yield* call("GET", "/v1/workspaces/ws_default/members")).body).toMatchObject({
					revision: 1,
					members: [result.member],
				})
				expect(yield* call("POST", path, invite)).toMatchObject({
					status: 409,
					body: {
						error: {
							message: `new@example.test is already a member. For another key, create one with member_id ${result.member.id}.`,
						},
					},
				})
				const headers = bearer(key.secret ?? "")
				expect((yield* call("GET", "/v1/agents", undefined, headers)).status).toBe(200)
				expect(
					(yield* call("POST", "/v1/agents", { name: "A", model: "gpt-4o-mini" }, headers)).status,
				).toBe(403)
				expect((yield* call("GET", path, undefined, headers)).status).toBe(403)
				const another = (yield* call("POST", path, { ...invite, identifier: "other" })).body as {
					id: string
					token: string
				}
				expect((yield* call("DELETE", path + "/" + another.id)).status).toBe(200)
				expect((yield* accept(another.token)).status).toBe(404)
				expect((yield* call("GET", path)).body).toEqual({ data: [] })
			}),
		)
	})

	it("revokes dashboard credentials and follows role changes without exposing keys", async () => {
		await run((call, { directory }, dashboard) =>
			Effect.gen(function* () {
				const open = (key: string) => dashboard({ type: "open", key })
				expect(yield* open("wrong")).toBeNull()
				const attempts: Array<string> = []
				const fromBusy = dashboard({
					type: "open",
					key: TEST_API_KEY,
					address: "203.0.113.7",
				}).pipe(
					Effect.provideService(FailedKeyLimiter, {
						failed: () => Effect.succeed(true),
						lookUp: (caller) => Effect.sync(() => attempts.push(caller) <= 1),
					}),
				)
				expect(yield* fromBusy).toMatchObject({ type: "opened" })
				expect(yield* fromBusy).toEqual({ type: "limited", retry_after_seconds: 10 })
				expect(attempts).toEqual(["sign-in 203.0.113.7", "sign-in 203.0.113.7"])
				const owner = yield* open(TEST_API_KEY)
				if (owner?.type !== "opened") {
					throw new Error("sign-in failed")
				}
				expect(owner.token).not.toContain(TEST_API_KEY)
				const path = "/v1/workspaces/ws_default/members"
				const added = yield* call(
					"POST",
					path,
					{ identifier: "reader", display_name: "Reader", role: "viewer" },
					bearer(owner.token),
				)
				expect(added.status).toBe(201)
				const id = (added.body as { id: string }).id
				const key = decodeKey(
					(yield* call("POST", "/v1/api_keys", {
						name: "Reader",
						workspace_id: "ws_default",
						member_id: id,
					})).body,
				)
				const reader = yield* open(key.secret ?? "")
				if (reader?.type !== "opened") {
					throw new Error("member sign-in failed")
				}
				const token = reader.token
				const issue = {
					type: "authorize",
					token,
					code: "code",
					binding: "client",
					proof: "challenge",
				} as const
				expect(yield* dashboard({ ...issue, token: owner.token })).toBeNull()
				expect(yield* dashboard(issue)).toEqual({ type: "granted" })
				const access = "cfom_r_" + "x".repeat(43)
				const exchange = {
					type: "exchange",
					token: "code",
					binding: "client",
					proof: "challenge",
					access,
					refresh: "refresh",
				} as const
				expect(yield* dashboard(exchange)).toEqual({ type: "granted" })
				expect(yield* dashboard({ type: "inspect", token: access })).toBeNull()
				expect((yield* call("GET", "/v1/agents", undefined, bearer(access))).status).toBe(200)
				expect((yield* call("GET", "/v1/api_keys", undefined, bearer(access))).status).toBe(403)
				expect((yield* call("GET", "/v1/vaults", undefined, bearer(access))).body).toMatchObject({
					error: {
						message:
							"This call needs the vaults:read scope. The access given to this app does not include it.",
					},
				})
				const headers = bearer(token)
				expect((yield* call("GET", "/v1/auth/verify", undefined, headers)).body).toEqual({
					type: "authentication_verified",
					role: "viewer",
				})
				expect(yield* open(token)).toBeNull()
				const reads = (["getDashboard", "getNamedApiKey", "activeMember"] as const).map((method) =>
					vi.spyOn(directory, method),
				)
				expect(yield* dashboard({ type: "inspect", token })).toMatchObject({ type: "active" })
				expect((yield* call("GET", "/v1/agents", undefined, headers)).status).toBe(200)
				// The dashboard's own check and the request's: one read of the directory each.
				expect(reads.map(({ mock }) => mock.calls.length)).toEqual([2, 0, 0])
				expect(
					(yield* call("POST", "/v1/agents", { name: "A", model: "gpt-4o-mini" }, headers)).status,
				).toBe(403)
				expect(yield* dashboard({ type: "revoke", token, id: owner.id })).toBeNull()
				const list = yield* dashboard({ type: "list", token })
				expect(list).toMatchObject({ type: "sessions", sessions: [{ id: reader.id }] })
				expect(JSON.stringify(list)).not.toContain(token)
				yield* call("PATCH", path + "/" + id, { role: "member" })
				expect(
					(yield* call("POST", "/v1/agents", { name: "A", model: "gpt-4o-mini" }, bearer(access)))
						.status,
				).toBe(403)
				yield* dashboard({ type: "invalidate", token: "refresh" })
				expect((yield* call("GET", "/v1/agents", undefined, bearer(access))).status).toBe(401)
				expect(
					(yield* call("POST", "/v1/agents", { name: "A", model: "gpt-4o-mini" }, headers)).status,
				).toBe(201)
				yield* call("DELETE", path + "/" + id)
				expect((yield* call("GET", "/v1/agents", undefined, headers)).status).toBe(401)
				expect(yield* dashboard({ type: "inspect", token })).toBeNull()
				expect(yield* dashboard({ type: "revoke", token: owner.token, id: owner.id })).toEqual({
					type: "revoked",
				})
				expect((yield* call("GET", path, undefined, bearer(owner.token))).status).toBe(401)
			}),
		)
	})

	it("enforces the current role of member keys and refuses stale membership snapshots", async () => {
		await run((call) =>
			Effect.gen(function* () {
				const path = "/v1/workspaces/ws_default/members"
				const member = { identifier: "reader@example.test", display_name: "Reader", role: "viewer" }
				const added = yield* call("POST", path, member)
				expect(added.status).toBe(201)
				const id = (added.body as { id: string }).id
				expect(
					(yield* call("POST", path, { ...member, identifier: "Reader@example.test" })).status,
				).toBe(409)
				const key = yield* call("POST", "/v1/api_keys", {
					name: "Reader",
					workspace_id: "ws_default",
					member_id: id,
				})
				expect(key.body).toMatchObject({ member_id: id })
				const headers = bearer(decodeKey(key.body).secret ?? "")
				const verified = (as?: Record<string, string>) =>
					Effect.map(call("GET", "/v1/auth/verify", undefined, as), ({ body }) => body)
				const type = "authentication_verified"
				expect(yield* verified(headers)).toEqual({ type, role: "viewer" })
				expect(yield* verified()).toEqual({ type })
				const service = decodeKey((yield* call("POST", "/v1/api_keys", { name: "CI" })).body)
				expect(yield* verified(bearer(service.secret ?? ""))).toEqual({ type })
				const agent = yield* call("POST", "/v1/agents", { name: "A", model: "gpt-4o-mini" })
				const agentId = (agent.body as { id: string }).id
				expect((yield* call("GET", "/v1/agents", undefined, headers)).status).toBe(200)
				const refused = yield* call("POST", "/v1/agents/" + agentId, { name: "B" }, headers)
				expect(refused.status).toBe(403)
				expect(decodeError(refused.body).error.message).toBe(
					"This call needs the agents:write scope. Your role in this workspace is viewer, which does not allow it.",
				)
				expect((yield* call("PATCH", path + "/" + id, { role: "admin" }, headers)).status).toBe(403)
				expect((yield* call("PATCH", path + "/" + id, { role: "member" })).status).toBe(200)
				expect(yield* verified(headers)).toEqual({ type, role: "member" })
				const limited = decodeKey(
					(yield* call("POST", "/v1/api_keys", {
						name: "Read agents",
						workspace_id: "ws_default",
						member_id: id,
						scopes: ["agents:read"],
					})).body,
				)
				const narrow = yield* call(
					"POST",
					"/v1/sessions",
					{ agent: agentId },
					bearer(limited.secret ?? ""),
				)
				expect(narrow.status).toBe(403)
				expect(decodeError(narrow.body).error.message).toBe(
					"This call needs the sessions:write scope. The API key was made without it.",
				)
				expect(
					(yield* call("POST", "/v1/api_keys", { name: "Missing workspace", member_id: id }))
						.status,
				).toBe(400)
				const other = (yield* call("POST", "/v1/workspaces", { name: "Other" })).body as {
					id: string
				}
				expect(
					(yield* call("POST", "/v1/api_keys", {
						name: "Other",
						member_id: id,
						workspace_id: other.id,
					})).status,
				).toBe(400)
				const opened = yield* call("POST", "/v1/sessions", { agent: agentId }, headers)
				expect(opened.status).toBe(201)
				expect(opened.body).toMatchObject({ created_by_member: id })
				const sync = { members: [member], revision: 1, watermark: 10 }
				expect((yield* call("POST", path + "/sync", sync)).status).toBe(409)
				expect((yield* call("POST", path + "/sync", { ...sync, revision: 2 })).body).toMatchObject({
					revision: 3,
					members: [{ ...member, id }],
				})
				expect((yield* call("POST", path + "/sync", { ...sync, revision: 3 })).status).toBe(409)
				expect((yield* call("POST", "/v1/sessions", { agent: agentId }, headers)).status).toBe(403)
				expect((yield* call("DELETE", path + "/" + id)).status).toBe(200)
				expect((yield* call("GET", "/v1/agents", undefined, headers)).status).toBe(401)
				expect((yield* call("POST", path, member)).status).toBe(201)
				expect((yield* call("GET", "/v1/agents", undefined, headers)).status).toBe(401)
			}),
		)
	})

	it("records the acting key on audit entries for key, vault and credential changes", async () => {
		await run((call) =>
			Effect.gen(function* () {
				const key = decodeKey((yield* call("POST", "/v1/api_keys", { name: "ops" })).body)
				const asKey = bearer(key.secret ?? "")
				const vault = (yield* call("POST", "/v1/vaults", { display_name: "Keys" }, asKey)).body as {
					readonly id: string
				}
				const credential = yield* call(
					"POST",
					`/v1/vaults/${vault.id}/credentials`,
					{
						auth: {
							type: "static_secret",
							token: "tok-first-do-not-leak",
							scope: { match: "prefix", targets: ["https://service.example.com/"] },
							send: { type: "header", name: "Authorization", value: "Bearer {token}" },
						},
					},
					asKey,
				)
				expect(credential.status).toBe(201)
				const credentialId = (credential.body as { readonly id: string }).id
				const credentialPath = `/v1/vaults/${vault.id}/credentials/${credentialId}`
				expect(
					(yield* call("POST", credentialPath, { token: "tok-second-do-not-leak" }, asKey)).status,
				).toBe(200)
				expect((yield* call("POST", `${credentialPath}/archive`, undefined, asKey)).status).toBe(
					200,
				)
				expect((yield* call("DELETE", `/v1/vaults/${vault.id}`, undefined, asKey)).status).toBe(200)
				expect((yield* call("POST", `/v1/api_keys/${key.id}/archive`)).status).toBe(200)
				expect((yield* call("POST", `/v1/api_keys/${key.id}/archive`)).status).toBe(200)

				const audit = (yield* call("GET", "/v1/audit?limit=100")).body as {
					readonly data: ReadonlyArray<{
						readonly action: string
						readonly actor_id: string | null
						readonly resource_id: string
						readonly detail: unknown
					}>
				}
				expect(
					audit.data
						.map((record) => [record.action, record.actor_id, record.resource_id])
						.toReversed(),
				).toEqual([
					["api_key.created", "root", key.id],
					["vault.created", key.id, vault.id],
					["vault_credential.created", key.id, credentialId],
					["vault_credential.updated", key.id, credentialId],
					["vault_credential.archived", key.id, credentialId],
					["vault.deleted", key.id, vault.id],
					["vault_credential.deleted", key.id, credentialId],
					["api_key.archived", "root", key.id],
				])
				expect(audit.data.at(-4)?.detail).toEqual({ vault_id: vault.id, secret_replaced: true })
				expect(JSON.stringify(audit)).not.toContain("do-not-leak")
				expect((yield* call("GET", "/v1/audit/verify")).body).toMatchObject({ valid: true })

				type Records = ReadonlyArray<{ readonly action: string; readonly occurred_at: string }>
				const actions = (records: Records) => records.map(({ action }) => action)
				const filtered = (query: string) =>
					Effect.map(
						call("GET", `/v1/audit?${query}`),
						({ body }) => (body as { readonly data: Records }).data,
					)
				expect(actions(yield* filtered(`actor_id=root&resource_id=${key.id}`))).toEqual([
					"api_key.archived",
					"api_key.created",
				])
				const paged = yield* call("GET", `/v1/audit?resource_id=${credentialId}&limit=3`)
				expect((paged.body as { readonly data: Records }).data).toHaveLength(3)
				const after = (paged.body as { readonly next_page: string }).next_page
				expect(actions(yield* filtered(`resource_id=${credentialId}&page=${after}`))).toEqual([
					"vault_credential.created",
				])
				const newest = (yield* filtered("limit=1"))[0]?.occurred_at ?? ""
				const later = DateTime.formatIso(
					DateTime.add(DateTime.makeUnsafe(newest), { milliseconds: 1 }),
				)
				expect(yield* filtered(`from=${later}`)).toEqual([])
				expect(yield* filtered(`to=${later}`)).toHaveLength(8)
				expect((yield* filtered(`from=${newest}`)).length).toBeGreaterThan(0)
				expect(actions(yield* filtered(`to=${newest}`))).not.toContain("api_key.archived")
				const exported = yield* call("GET", `/v1/audit/export?resource_id=${vault.id}`)
				expect(actions((exported.body as { readonly records: Records }).records)).toEqual([
					"vault.created",
					"vault.deleted",
				])
			}),
		)
	})

	it("returns the secret once, authenticates until archived, and keeps key management to the root key", async () => {
		await run((call) =>
			Effect.gen(function* () {
				const created = yield* call("POST", "/v1/api_keys", { name: " ci deploys " })
				expect(created.status).toBe(201)
				const key = decodeKey(created.body)
				expect(key.name).toBe("ci deploys")
				expect(key.status).toBe("active")
				expect(key.archived_at).toBeNull()
				const secret = key.secret ?? ""
				expect(secret).toMatch(/^cfk_[A-Za-z0-9_-]{43}$/)
				expect(secret.startsWith(key.hint)).toBe(true)
				expect(key.hint.length).toBeLessThan(10)

				const fetched = yield* call("GET", `/v1/api_keys/${key.id}`)
				expect(fetched.status).toBe(200)
				expect(fetched.body).not.toHaveProperty("secret")
				expect(JSON.stringify(fetched.body)).not.toContain(secret.slice(8))

				const listed = decodeList((yield* call("GET", "/v1/api_keys")).body)
				expect(listed.data.map((k) => k.id)).toEqual([key.id])
				expect(listed.data[0]).not.toHaveProperty("secret")

				expect((yield* call("GET", "/v1/auth/verify", undefined, bearer(secret))).status).toBe(200)
				expect((yield* call("GET", "/v1/agents", undefined, { "x-api-key": secret })).status).toBe(
					200,
				)

				for (const [method, path] of [
					["GET", "/v1/api_keys"],
					["POST", "/v1/api_keys"],
					["GET", `/v1/api_keys/${key.id}`],
					["POST", `/v1/api_keys/${key.id}/archive`],
				] as const) {
					const refused = yield* call(
						method,
						path,
						method === "POST" ? { name: "x" } : undefined,
						bearer(secret),
					)
					expect(refused.status).toBe(403)
					expect(decodeError(refused.body).error.type).toBe("permission_error")
				}

				const archived = yield* call("POST", `/v1/api_keys/${key.id}/archive`)
				expect(archived.status).toBe(200)
				expect(decodeKey(archived.body).status).toBe("archived")
				expect(decodeKey(archived.body).archived_at).not.toBeNull()
				expect((yield* call("POST", `/v1/api_keys/${key.id}/archive`)).status).toBe(200)

				expect((yield* call("GET", "/v1/auth/verify", undefined, bearer(secret))).status).toBe(401)
				expect((yield* call("GET", "/v1/api_keys", undefined, bearer(secret))).status).toBe(401)

				expect(decodeList((yield* call("GET", "/v1/api_keys")).body).data).toEqual([])
				const withArchived = decodeList(
					(yield* call("GET", "/v1/api_keys?include_archived=true")).body,
				)
				expect(withArchived.data.map((k) => k.id)).toEqual([key.id])
			}),
		)
	})

	it("records a key's last use at most once an hour, and refuses it after its expiry with api_key_expired", async () => {
		let now = Date.parse("2027-01-01T00:00:00Z")
		const at = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
			Effect.clockWith((clock) =>
				Effect.provideService(effect, Clock.Clock, {
					currentTimeMillisUnsafe: () => now,
					currentTimeMillis: Effect.sync(() => now),
					currentTimeNanosUnsafe: () => BigInt(now) * 1_000_000n,
					currentTimeNanos: Effect.sync(() => BigInt(now) * 1_000_000n),
					monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
					monotonicTimeNanos: clock.monotonicTimeNanos,
					sleep: (duration) => clock.sleep(duration),
				}),
			)
		await run((call) =>
			at(
				Effect.gen(function* () {
					const past = yield* call("POST", "/v1/api_keys", {
						name: "late",
						expires_at: "2026-12-31T00:00:00Z",
					})
					expect(past.status).toBe(400)
					expect(decodeError(past.body).error.message).toBe(
						"expires_at 2026-12-31T00:00:00Z is not in the future. Send a later time, or leave expires_at out for a key that does not expire.",
					)

					const created = decodeKey(
						(yield* call("POST", "/v1/api_keys", {
							name: "rotating",
							expires_at: "2027-01-02T00:00:00Z",
						})).body,
					)
					expect(Date.parse(created.expires_at ?? "")).toBe(Date.parse("2027-01-02T00:00:00Z"))
					expect(created.last_used_at).toBeNull()
					const secret = created.secret ?? ""
					const lastUsed = function* () {
						const key = decodeKey((yield* call("GET", `/v1/api_keys/${created.id}`)).body)
						return key.last_used_at === null ? null : Date.parse(key.last_used_at)
					}

					expect((yield* call("GET", "/v1/auth/verify", undefined, bearer(secret))).status).toBe(
						200,
					)
					expect(yield* lastUsed()).toBe(Date.parse("2027-01-01T00:00:00Z"))
					now += 59 * 60 * 1000
					expect((yield* call("GET", "/v1/agents", undefined, bearer(secret))).status).toBe(200)
					expect(yield* lastUsed()).toBe(Date.parse("2027-01-01T00:00:00Z"))
					now += 60 * 1000
					expect((yield* call("GET", "/v1/agents", undefined, bearer(secret))).status).toBe(200)
					expect(yield* lastUsed()).toBe(Date.parse("2027-01-01T01:00:00Z"))

					now = Date.parse("2027-01-02T00:00:00Z")
					const expired = yield* call("GET", "/v1/agents", undefined, bearer(secret))
					expect(expired.status).toBe(401)
					expect(decodeError(expired.body).error).toEqual({
						type: "authentication_error",
						code: "api_key_expired",
						message: `API key ${created.id} expired at 2027-01-02T00:00:00.000Z. Create a new key with POST /v1/api_keys.`,
					})
					expect(yield* lastUsed()).toBe(Date.parse("2027-01-01T01:00:00Z"))
				}),
			),
		)
	})

	it("keeps archiving, restoring and deleting a workspace to the root key, and archives the keys pinned to a deleted workspace", async () => {
		await run((call) =>
			Effect.gen(function* () {
				const workspace = (
					(yield* call("POST", "/v1/workspaces", { name: "Pinned" })).body as { id: string }
				).id
				const pinned = decodeKey(
					(yield* call("POST", "/v1/api_keys", { name: "backend", workspace_id: workspace })).body,
				)
				const secret = pinned.secret ?? ""
				for (const [method, path, verb] of [
					["POST", `/v1/workspaces/${workspace}/archive`, "archive"],
					["POST", `/v1/workspaces/${workspace}/restore`, "restore"],
					["DELETE", `/v1/workspaces/${workspace}`, "delete"],
				] as const) {
					const refused = yield* call(method, path, undefined, bearer(secret))
					expect(refused.status, `${method} ${path}`).toBe(403)
					expect(decodeError(refused.body).error).toMatchObject({
						type: "permission_error",
						message: `Only the deployment's root API key can ${verb} a workspace.`,
					})
				}
				expect(
					(yield* call("GET", `/v1/workspaces/${workspace}`, undefined, bearer(secret))).status,
				).toBe(200)

				expect((yield* call("DELETE", `/v1/workspaces/${workspace}`)).status).toBe(200)
				const after = decodeKey((yield* call("GET", `/v1/api_keys/${pinned.id}`)).body)
				expect(after.status).toBe("archived")
				expect((yield* call("GET", "/v1/auth/verify", undefined, bearer(secret))).status).toBe(401)
			}),
		)
	})

	it("limits a key to its scopes, keeps a key without scopes as it was, and refuses a scope nobody has (KIR-880)", async () => {
		await run((call) =>
			Effect.gen(function* () {
				const reader = decodeKey(
					(yield* call("POST", "/v1/api_keys", { name: "dashboard", scopes: ["sessions:read"] }))
						.body,
				)
				expect(reader.scopes).toEqual(["sessions:read"])
				const asReader = bearer(reader.secret ?? "")
				expect((yield* call("GET", "/v1/sessions", undefined, asReader)).status).toBe(200)
				const agent = yield* call("POST", "/v1/agents", { name: "A", model: "gpt-4o-mini" })
				expect(agent.status).toBe(201)
				const environment = yield* call("POST", "/v1/environments", { name: "E" })
				const session = (yield* call("POST", "/v1/sessions", {
					agent: (agent.body as { readonly id: string }).id,
					environment_id: (environment.body as { readonly id: string }).id,
				})).body as { readonly id: string }
				const sent = yield* call(
					"POST",
					`/v1/sessions/${session.id}/events`,
					{ events: [{ type: "user.message", content: [{ type: "text", text: "hi" }] }] },
					asReader,
				)
				expect(sent.status).toBe(403)
				expect(decodeError(sent.body).error).toMatchObject({
					type: "permission_error",
					message: "This call needs the sessions:write scope. The API key was made without it.",
				})
				expect((yield* call("GET", "/v1/agents", undefined, asReader)).status).toBe(403)

				const everything = decodeKey((yield* call("POST", "/v1/api_keys", { name: "ci" })).body)
				expect(everything.scopes).toBeNull()
				expect(
					(yield* call("GET", "/v1/agents", undefined, bearer(everything.secret ?? ""))).status,
				).toBe(200)

				const listed = decodeList((yield* call("GET", "/v1/api_keys")).body).data
				expect(listed.find(({ id }) => id === reader.id)?.scopes).toEqual(["sessions:read"])
				expect(decodeKey((yield* call("GET", `/v1/api_keys/${reader.id}`)).body).scopes).toEqual([
					"sessions:read",
				])

				const unknown = yield* call("POST", "/v1/api_keys", {
					name: "typo",
					scopes: ["session:read", "api_keys:write"],
				})
				expect(unknown.status).toBe(400)
				expect(decodeError(unknown.body).error.message).toContain(
					"session:read, api_keys:write are not scopes",
				)
			}),
		)
	})

	it("refuses unknown keys, blank names and missing ids", async () => {
		await run((call) =>
			Effect.gen(function* () {
				const forged = `cfk_${"A".repeat(43)}`
				expect((yield* call("GET", "/v1/auth/verify", undefined, bearer(forged))).status).toBe(401)
				expect((yield* call("POST", "/v1/api_keys", { name: "   " })).status).toBe(400)
				expect((yield* call("GET", "/v1/api_keys/key_missing")).status).toBe(404)
				expect((yield* call("POST", "/v1/api_keys/key_missing/archive")).status).toBe(404)

				const first = decodeKey((yield* call("POST", "/v1/api_keys", { name: "one" })).body)
				const second = decodeKey((yield* call("POST", "/v1/api_keys", { name: "two" })).body)
				expect(first.secret).not.toBe(second.secret)
				expect(first.id).not.toBe(second.id)
				yield* call("POST", `/v1/api_keys/${first.id}/archive`)
				expect(
					(yield* call("GET", "/v1/auth/verify", undefined, bearer(second.secret ?? ""))).status,
				).toBe(200)
			}),
		)
	})

	it("tells a caller without a key how to send one, and gives every wrong key the same answer", async () => {
		await run((call) =>
			Effect.gen(function* () {
				const refusal = (headers: Readonly<Record<string, string>>) =>
					Effect.map(call("GET", "/v1/auth/verify", undefined, headers), (res) => {
						expect(res.status).toBe(401)
						return decodeError(res.body).error.message
					})
				const noKey =
					"No API key was sent. Send it as Authorization: Bearer <key> or in the x-api-key header."
				expect(yield* refusal({})).toBe(noKey)
				expect(yield* refusal({ "x-api-key": "" })).toBe(noKey)

				const archived = decodeKey((yield* call("POST", "/v1/api_keys", { name: "old" })).body)
				yield* call("POST", `/v1/api_keys/${archived.id}/archive`)
				for (const secret of [archived.secret ?? "", `cfk_${"A".repeat(43)}`, "not-a-key"]) {
					expect(yield* refusal(bearer(secret))).toBe("Invalid or missing API key.")
				}
				expect(yield* refusal(bearer("ses_tok_none"))).toBe(
					"Invalid or expired session token. Mint a new one.",
				)
			}),
		)
	})

	it("serves project routes with the root key when API-key storage is omitted", async () => {
		const base = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "unused", 1, 1),
		)
		const { health, ...projectGroups } = Struct.omit(CheckfuApi.groups, [
			"workspaces",
			"invitation",
			"invite_page",
			"workspace_invites",
			"workspace_members",
			"api_keys",
			"custody",
			"budgets",
			"usage",
			"audit",
			"activity",
		])
		const projectApi = HttpApi.make(CheckfuApi.identifier)
			.add(health, ...Object.values(projectGroups))
			.annotateMerge(CheckfuApi.annotations)
		const makeProjectHandler = makeApiHandlerFor(
			HttpApiBuilder.layer(projectApi).pipe(
				Layer.provide(ProjectHandlersLive),
				Layer.provide([
					WorkspaceScopeLive,
					AuthenticationLive.pipe(Layer.provide([Mac.layerWebCrypto, Digest.layerWebCrypto])),
				]),
			),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* makeProjectHandler.pipe(
						Effect.provideService(NamedApiKeysEnabled, false),
					)
					const accepted = yield* sendRequest(fetch, {
						method: "GET",
						path: "/v1/auth/verify",
						headers: AUTH_HEADERS,
					})
					expect(accepted.status).toBe(200)

					const rejected = yield* sendRequest(fetch, {
						method: "GET",
						path: "/v1/auth/verify",
						headers: bearer(`cfk_${"A".repeat(43)}`),
					})
					expect(rejected.status).toBe(401)
					const omitted = yield* sendRequest(fetch, {
						method: "GET",
						path: "/v1/api_keys",
						headers: AUTH_HEADERS,
					})
					expect(omitted.status).toBe(404)
				}).pipe(
					Effect.provideService(WorkspaceContext, { workspaceId: DEFAULT_WORKSPACE_ID }),
					Effect.scoped,
					Effect.provide(base.layer),
				),
			)
		} finally {
			await base.closeAll()
		}
	})

	it("rejects forged or erased tenant-routed cfk_ tokens without instantiating TenantDO", async () => {
		const seenTenants: Array<string> = []
		let unavailable = false
		const spy = Layer.effect(
			TenantClient,
			Effect.map(TenantClient, (inner) => ({
				...inner,
				directory: {
					...inner.directory,
					getWorkspace: (id) =>
						unavailable
							? Effect.die(new Error("Directory unavailable"))
							: inner.directory.getWorkspace(id),
				},
				forTenant: (id: string) => {
					seenTenants.push(id)
					return inner.forTenant(id)
				},
			})),
		)
		await run(
			(call, tenants) =>
				Effect.gen(function* () {
					const mkKey = (ws: string, id: string, rawKey: string) =>
						tenants
							.forTenant(ws)
							.createApiKey({ id, prefix: rawKey.slice(0, 20), rawKey, name: id })
					const defKey = `cfk_${DEFAULT_WORKSPACE_ID}.defaultsecret0123456789`
					yield* mkKey(DEFAULT_WORKSPACE_ID, "key_def", defKey)
					expect((yield* call("GET", "/v1/auth/verify", undefined, bearer(defKey))).status).toBe(
						200,
					)

					const wsA = (
						(yield* call("POST", "/v1/workspaces", { name: "Active" })).body as { id: string }
					).id
					const wsE = (
						(yield* call("POST", "/v1/workspaces", { name: "Erased" })).body as { id: string }
					).id
					expect((yield* call("DELETE", `/v1/workspaces/${wsE}`)).status).toBe(200)
					const actKey = `cfk_${wsA}.activesecret0123456789`
					yield* mkKey(wsA, "key_act", actKey)
					seenTenants.length = 0

					for (const [id, tok] of [
						[
							"nonexistent_tenant_xyz",
							"cfk_nonexistent_tenant_xyz.0123456789abcdef0123456789abcdef",
						],
						[wsE, `cfk_${wsE}.0123456789abcdef0123456789abcdef`],
					] as const) {
						expect((yield* call("GET", "/v1/auth/verify", undefined, bearer(tok))).status).toBe(401)
						expect(seenTenants).not.toContain(id)
					}
					for (const [path, key, code] of [
						["/v1/auth/verify", actKey, 200],
						[`/v1/workspaces/${wsA}`, actKey, 200],
						[`/v1/workspaces/${DEFAULT_WORKSPACE_ID}`, actKey, 403],
						[`/v1/workspaces/${wsA}`, defKey, 403],
					] as const) {
						expect((yield* call("GET", path, undefined, bearer(key))).status).toBe(code)
					}
					expect(seenTenants).toContain(wsA)
					seenTenants.length = 0
					unavailable = true
					expect(
						(yield* call("GET", "/v1/auth/verify", undefined, bearer(actKey))).status,
					).toBeGreaterThanOrEqual(500)
					expect(seenTenants).not.toContain(wsA)
					unavailable = false
					yield* tenants.forTenant(wsA).revokeApiKey("key_act")
					expect((yield* call("GET", "/v1/auth/verify", undefined, bearer(actKey))).status).toBe(
						401,
					)
					const nextKey = `cfk_${wsA}.newsecret0123456789`
					yield* mkKey(wsA, "key_next", nextKey)
					expect((yield* call("GET", "/v1/auth/verify", undefined, bearer(nextKey))).status).toBe(
						200,
					)
					yield* tenants.directory.beginWorkspaceErasure(wsA, false)
					seenTenants.length = 0
					expect((yield* call("GET", "/v1/auth/verify", undefined, bearer(nextKey))).status).toBe(
						401,
					)
					expect(seenTenants).not.toContain(wsA)
				}),
			spy,
		)
	})
})
