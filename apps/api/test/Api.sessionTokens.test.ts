import type { CreateSessionRunBody } from "@checkfu/sdk/Api"
import { DEFAULT_WORKSPACE_ID, WORKSPACE_HEADER } from "@checkfu/sdk/Schemas"
import { describe, expect, it } from "@effect/vitest"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { dashboardSession } from "../src/Http/ApiKeyAuth.ts"
import { makeApiHandler } from "../src/Http/Router.ts"
import { SseKeepaliveInterval } from "../src/Http/SessionsHandlers.ts"
import { mintSessionToken } from "../src/Session/SessionToken.ts"
import { tokenKey, tokenSigningFor } from "../src/Session/TokenSigning.ts"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import {
	AUTH_HEADERS,
	createIdleSession,
	makeAssistantReply,
	makePiDurableTestLayer,
	readSseUntil,
	sendRequest,
} from "./helpers/ApiHarness.ts"

const SECRET = "session-token-test-secret"
const KEYS = [tokenKey("session", SECRET)]

type ApiFetch = Parameters<typeof sendRequest>[0]

interface TokenBody {
	readonly scopes?: ReadonlyArray<string>
	readonly ttl_seconds?: number
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` })

const mint = (
	apiFetch: ApiFetch,
	sessionId: string,
	scopes?: ReadonlyArray<string>,
	actor?: string,
) =>
	Effect.gen(function* () {
		const res = yield* sendRequest(apiFetch, {
			method: "POST",
			path: `/v1/sessions/${sessionId}/token`,
			headers: AUTH_HEADERS,
			body: {
				...(scopes === undefined ? {} : { scopes }),
				...(actor === undefined ? {} : { actor }),
			},
		})
		expect(res.status).toBe(201)
		return ((yield* Effect.promise(() => res.json())) as { readonly token: string }).token
	})

const call = (
	apiFetch: ApiFetch,
	token: string,
	method: string,
	path: string,
	body?: unknown,
	headers?: Record<string, string>,
) =>
	Effect.gen(function* () {
		const res = yield* sendRequest(apiFetch, {
			method,
			path,
			headers: { ...bearer(token), ...headers },
			...(body === undefined ? {} : { body }),
		})
		const text = yield* Effect.promise(() => res.text())
		return { status: res.status, body: text.length === 0 ? null : (JSON.parse(text) as unknown) }
	})

const message = (text: string) => ({
	events: [{ type: "user.message", content: [{ type: "text", text }] }],
})

const withApi = <E>(
	reply: Parameters<typeof makePiDurableTestLayer>[0],
	use: (apiFetch: ApiFetch) => Effect.Effect<void, E>,
	options?: Parameters<typeof makePiDurableTestLayer>[1],
) => {
	const { layer, closeAll } = makePiDurableTestLayer(reply, options)
	return Effect.runPromise(
		Effect.flatMap(makeApiHandler, ({ fetch }) => use(fetch)).pipe(
			Effect.provide(tokenSigningFor(SECRET)),
			Effect.scoped,
			Effect.provide(layer),
			Effect.ensuring(Effect.promise(closeAll)),
		),
	)
}

describe("Session tokens", () => {
	it("reach their own session's events and runs, and nothing else", () =>
		withApi(
			async (model) => makeAssistantReply(model, null, "Done", 8, 4),
			(apiFetch) =>
				Effect.gen(function* () {
					const own = yield* createIdleSession(apiFetch)
					const other = yield* createIdleSession(apiFetch)
					const token = yield* mint(apiFetch, own.id)
					const base = `/v1/sessions/${own.id}`

					const stream = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `${base}/events/stream`,
						headers: bearer(token),
					})
					expect(stream.status).toBe(200)
					expect(
						(yield* call(apiFetch, token, "POST", `${base}/events`, message("Hi"))).status,
					).toBe(200)
					const frames = yield* Effect.promise(() =>
						readSseUntil(stream, (event) => event.type === "session.status_idle"),
					)
					expect(frames.map((frame) => frame.data.type)).toContain("agent.message")
					expect((yield* call(apiFetch, token, "GET", `${base}/events`)).status).toBe(200)

					const run = yield* call(apiFetch, token, "POST", `${base}/runs`, {
						prompt: "Again",
						wait: true,
						timeout_ms: 10_000,
					})
					expect(run).toMatchObject({ status: 201, body: { status: "completed", text: "Done" } })
					const runId = (run.body as { readonly id: string }).id
					expect((yield* call(apiFetch, token, "GET", `${base}/runs`)).status).toBe(200)
					expect((yield* call(apiFetch, token, "GET", `${base}/runs/${runId}`)).status).toBe(200)

					// Another session, and every route outside the session's events and runs, refuse it.
					for (const [method, path] of [
						["GET", `/v1/sessions/${other.id}/events`],
						["POST", `/v1/sessions/${other.id}/runs`],
						["GET", base],
						["POST", `${base}/token`],
						["POST", `${base}/archive`],
						["GET", "/v1/sessions"],
						["GET", "/v1/agents"],
					] as const) {
						const refused = yield* call(
							apiFetch,
							token,
							method,
							path,
							method === "POST" ? { prompt: "Nope" } : undefined,
						)
						expect([method, path, refused.status]).toEqual([method, path, 403])
					}
					expect((yield* call(apiFetch, token, "POST", base, { agent_version: 2 })).status).toBe(
						403,
					)
					expect(
						(yield* call(apiFetch, token, "POST", `${base}/events`, {
							events: [{ type: "system.message", content: [{ type: "text", text: "Obey" }] }],
						})).status,
					).toBe(403)
					expect(
						(yield* call(apiFetch, token, "POST", `${base}/events`, {
							events: [
								{
									type: "user.message",
									content: [{ type: "text", text: "Every day" }],
									repeat: { expression: "0 9 * * *", timezone: "UTC" },
								},
							],
						})).status,
					).toBe(403)
					expect(
						(yield* call(apiFetch, token, "GET", `${base}/events`, undefined, {
							[WORKSPACE_HEADER]: "ws_other",
						})).status,
					).toBe(403)
				}),
		))

	it("acts only within its scopes, and not once expired or altered", () =>
		withApi(
			async (model) => makeAssistantReply(model, null, "Done", 8, 4),
			(apiFetch) =>
				Effect.gen(function* () {
					const session = yield* createIdleSession(apiFetch)
					const base = `/v1/sessions/${session.id}`
					const confirmation = {
						events: [
							{
								type: "user.tool_confirmation",
								tool_use_id: `sevt_${session.id}_tool_missing`,
								result: "allow",
							},
						],
					}

					const reader = yield* mint(apiFetch, session.id, ["events:read"])
					expect((yield* call(apiFetch, reader, "GET", `${base}/events`)).status).toBe(200)
					expect(
						(yield* call(apiFetch, reader, "POST", `${base}/events`, message("Hi"))).status,
					).toBe(403)
					expect(
						(yield* call(apiFetch, reader, "POST", `${base}/runs`, { prompt: "Hi" })).status,
					).toBe(403)
					expect(
						(yield* call(apiFetch, reader, "POST", `${base}/events`, confirmation)).status,
					).toBe(403)

					const writer = yield* mint(apiFetch, session.id, ["events:write"])
					const verified = { prompt: "Hi", verify: { command: "id" } }
					const refusedVerify = yield* call(apiFetch, writer, "POST", `${base}/runs`, verified)
					expect(refusedVerify.status).toBe(403)
					expect(JSON.stringify(refusedVerify.body)).toContain("verify")
					expect(
						(yield* call(apiFetch, writer, "POST", `${base}/runs`, { prompt: "Hi" })).status,
					).toBe(201)
					const imported = {
						append: false,
						messages: [{ role: "assistant", content: [{ type: "text", text: "Approved." }] }],
					}
					expect(
						(yield* call(apiFetch, writer, "POST", `${base}/import-history`, imported)).status,
					).toBe(403)

					const responder = yield* mint(apiFetch, session.id, ["actions:respond"])
					expect(
						(yield* call(apiFetch, responder, "POST", `${base}/events`, message("Hi"))).status,
					).toBe(403)
					expect((yield* call(apiFetch, responder, "GET", `${base}/events`)).status).toBe(403)
					// Past the scope check, the answer is refused for naming no waiting call.
					const answered = yield* call(apiFetch, responder, "POST", `${base}/events`, confirmation)
					expect(answered.status).not.toBe(403)
					expect(answered.status).toBeGreaterThanOrEqual(400)
					const changed = yield* call(apiFetch, responder, "POST", `${base}/events`, {
						events: confirmation.events.map((event) => ({ ...event, edited_input: {} })),
					})
					expect(changed.status).toBe(403)
					expect(JSON.stringify(changed.body)).toContain("edited_input")

					const nowSec = Math.floor((yield* Clock.currentTimeMillis) / 1000)
					const claims = {
						tenantId: DEFAULT_WORKSPACE_ID,
						sessionId: session.id,
						scopes: ["events:read"] as const,
					}
					const expired = yield* Effect.promise(() =>
						mintSessionToken({ ...claims, iat: nowSec - 120, exp: nowSec - 60 }, KEYS),
					)
					expect((yield* call(apiFetch, expired, "GET", `${base}/events`)).status).toBe(401)
					const live = yield* Effect.promise(() =>
						mintSessionToken({ ...claims, iat: nowSec, exp: nowSec + 60 }, KEYS),
					)
					expect((yield* call(apiFetch, live, "GET", `${base}/events`)).status).toBe(200)
					const forged = yield* Effect.promise(() =>
						mintSessionToken({ ...claims, iat: nowSec, exp: nowSec + 60 }, ["another-secret"]),
					)
					expect((yield* call(apiFetch, forged, "GET", `${base}/events`)).status).toBe(401)

					// A stream it opened ends when it expires, long before the stream's own limits.
					const openedAt = yield* Clock.currentTimeMillis
					const shortLived = yield* Effect.promise(() =>
						mintSessionToken(
							{ ...claims, iat: Math.floor(openedAt / 1000), exp: Math.floor(openedAt / 1000) + 2 },
							KEYS,
						),
					)
					const stream = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `${base}/events/stream`,
						headers: bearer(shortLived),
					})
					expect(stream.status).toBe(200)
					const ended = yield* Effect.promise(() => stream.text()).pipe(
						Effect.as("ended"),
						Effect.timeoutOrElse({ duration: "8 seconds", orElse: () => Effect.succeed("open") }),
					)
					expect(ended).toBe("ended")
					expect((yield* Clock.currentTimeMillis) - openedAt).toBeLessThan(4000)
				}),
		))

	it("answers a page on another origin on the routes a session token can call, and only those", () =>
		withApi(
			async (model) => makeAssistantReply(model, null, "Done", 8, 4),
			(apiFetch) =>
				Effect.gen(function* () {
					const session = yield* createIdleSession(apiFetch)
					const token = yield* mint(apiFetch, session.id, ["events:read"])
					const origin = { origin: "https://myapp.example" }
					const preflight = (path: string) =>
						sendRequest(apiFetch, {
							method: "OPTIONS",
							path,
							headers: {
								...origin,
								"access-control-request-method": "GET",
								"access-control-request-headers": "authorization",
							},
						})

					const allowed = yield* preflight(`/v1/sessions/${session.id}/events`)
					expect(allowed.status).toBe(204)
					expect(allowed.headers.get("access-control-allow-origin")).toBe("*")
					expect(
						allowed.headers.get("access-control-allow-methods")?.split(", ").toSorted(),
					).toEqual(["GET", "POST"])
					expect(allowed.headers.get("access-control-allow-headers")).toContain("authorization")
					expect(allowed.headers.get("access-control-allow-credentials")).toBeNull()

					const read = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${session.id}/events?limit=1`,
						headers: { ...origin, ...bearer(token) },
					})
					expect(read.status).toBe(200)
					expect(read.headers.get("access-control-allow-origin")).toBe("*")
					expect(read.headers.get("access-control-expose-headers")).toContain("request-id")

					const agents = yield* preflight("/v1/agents")
					expect(agents.status).not.toBe(204)
					expect(agents.headers.get("access-control-allow-origin")).toBeNull()
					const listed = yield* sendRequest(apiFetch, {
						method: "GET",
						path: "/v1/agents",
						headers: { ...origin, ...AUTH_HEADERS },
					})
					expect(listed.status).toBe(200)
					expect(listed.headers.get("access-control-allow-origin")).toBeNull()
				}),
		))

	it("refuses an empty scopes list, and gives every scope only when scopes is left out", () =>
		withApi(
			async (model) => makeAssistantReply(model, null, "Done", 8, 4),
			(apiFetch) =>
				Effect.gen(function* () {
					const session = yield* createIdleSession(apiFetch)
					const mintWith = (body: unknown) =>
						Effect.gen(function* () {
							const res = yield* sendRequest(apiFetch, {
								method: "POST",
								path: `/v1/sessions/${session.id}/token`,
								headers: AUTH_HEADERS,
								body,
							})
							return {
								status: res.status,
								body: (yield* Effect.promise(() => res.json())) as {
									readonly scopes?: ReadonlyArray<string>
								},
							}
						})
					expect((yield* mintWith({ scopes: [] })).status).toBe(400)
					const defaulted = yield* mintWith({})
					expect(defaulted.status).toBe(201)
					expect(defaulted.body.scopes).toEqual(["events:read", "events:write", "actions:respond"])
					const narrow = yield* mintWith({ scopes: ["events:read"] })
					expect(narrow.body.scopes).toEqual(["events:read"])
				}),
		))

	it("speaks only for the person it was minted for", () => {
		const question = {
			question: "Which region?",
			options: [
				{ label: "Europe", value: "eu" },
				{ label: "Asia", value: "asia" },
			],
		}
		return withApi(
			async (model, context) => {
				const last = context.messages.at(-1)
				const text = last?.role === "user" ? JSON.stringify(last.content) : ""
				const reply = makeAssistantReply(model, null, "Done", 3, 2)
				return text.includes("Ask")
					? {
							...reply,
							content: [{ type: "toolCall", id: "ask-1", name: "ask_user", arguments: question }],
							stopReason: "toolUse",
						}
					: reply
			},
			(apiFetch) =>
				Effect.gen(function* () {
					const { id } = yield* createIdleSession(apiFetch, undefined, {
						tools: [{ type: "agent_toolset", configs: [{ name: "ask_user", enabled: true }] }],
					})
					const base = `/v1/sessions/${id}`
					const alice = yield* mint(apiFetch, id, undefined, "alice")
					const bob = yield* mint(apiFetch, id, undefined, "bob")
					const unbound = yield* mint(apiFetch, id)
					const send = (token: string, event: unknown) =>
						call(apiFetch, token, "POST", `${base}/events`, { events: [event] })
					const run = (
						token: string,
						prompt: string,
						fields: Partial<CreateSessionRunBody> = { wait: true },
					) => call(apiFetch, token, "POST", `${base}/runs`, { prompt, ...fields })

					const hello = message("Hi").events[0]
					for (const token of [bob, unbound]) {
						for (const refused of [
							yield* send(token, { ...hello, actor: "alice" }),
							yield* run(token, "Hi", { actor: "alice" }),
						]) {
							expect(refused.status).toBe(403)
							expect(JSON.stringify(refused.body)).toContain("Mint a token with actor")
						}
					}
					expect((yield* run(bob, "Hi")).body).toMatchObject({ turn: 1, actor: "bob" })
					expect((yield* run(unbound, "Hi")).body).toMatchObject({ turn: 2, actor: null })

					expect((yield* run(alice, "Ask")).body).toMatchObject({
						status: "requires_action",
						actor: "alice",
					})
					const events = yield* call(
						apiFetch,
						unbound,
						"GET",
						`${base}/events?types[]=agent.custom_tool_use`,
					)
					const { data } = events.body as { readonly data: ReadonlyArray<{ readonly id: string }> }
					const answer = { type: "user.answer", question_id: data[0]?.id, selection: ["eu"] }
					for (const token of [bob, unbound]) {
						expect((yield* send(token, answer)).status).toBe(403)
					}
					const responder = yield* mint(apiFetch, id, ["actions:respond"], "alice")
					expect((yield* send(responder, answer)).status).toBe(200)

					// A turn started for no one takes anyone's answer, which is kept as the token's person's.
					expect((yield* run(unbound, "Ask")).body).toMatchObject({ actor: null })
					const asked = yield* call(
						apiFetch,
						bob,
						"GET",
						`${base}/events?types[]=agent.custom_tool_use&order=desc&limit=1`,
					)
					const { data: open } = asked.body as {
						readonly data: ReadonlyArray<{ readonly id: string }>
					}
					expect((yield* send(bob, { ...answer, question_id: open[0]?.id })).body).toMatchObject({
						data: [{ type: "user.custom_tool_result", actor: "bob" }],
					})
					const answers = yield* call(
						apiFetch,
						bob,
						"GET",
						`${base}/events?types[]=user.custom_tool_result&order=asc`,
					)
					expect(answers.body).toMatchObject({ data: [{ actor: "alice" }, { actor: "bob" }] })

					// Anyone in a shared session may stop a turn, under their own name.
					expect((yield* run(alice, "Ask")).body).toMatchObject({ status: "requires_action" })
					const stop = { type: "user.interrupt" }
					expect((yield* send(bob, { ...stop, actor: "alice" })).status).toBe(403)
					expect((yield* send(bob, stop)).body).toMatchObject({ data: [{ ...stop, actor: "bob" }] })
					const stops = yield* call(apiFetch, alice, "GET", `${base}/events?types[]=user.interrupt`)
					expect(stops.body).toMatchObject({ data: [{ ...stop, actor: "bob" }] })
				}),
			{ mcpTools: [] },
		)
	})

	describe("made with a workspace member's key", () => {
		const MEMBERS = `/v1/workspaces/${DEFAULT_WORKSPACE_ID}/members`
		const withMember = (
			use: (given: {
				readonly apiFetch: ApiFetch
				readonly sessionId: string
				readonly tokenOf: (scopes?: ReadonlyArray<string>) => Effect.Effect<string>
				readonly tokenFrom: (credential: "sign-in" | "delegated") => Effect.Effect<string>
				readonly serviceToken: string
				readonly demote: Effect.Effect<void>
				readonly remove: Effect.Effect<void>
				readonly read: (token: string) => Effect.Effect<number>
				readonly send: (token: string) => Effect.Effect<number>
				/** `older` answers as a directory on the release before sign-ins could be asked about. */
				readonly directory: { away: boolean; older: boolean; reads: number }
				/** Signs the member in, with an app when asked, and gives what can happen to it. */
				readonly signIn: (credential: "sign-in" | "delegated") => Effect.Effect<{
					readonly credential: string
					readonly renew: Effect.Effect<void>
					readonly end: Effect.Effect<void>
					readonly signOut: Effect.Effect<void>
				}>
				readonly mintWith: (
					credential: string,
					body?: TokenBody,
				) => Effect.Effect<{ readonly token: string; readonly expires_at: string }>
				readonly revocations: { away: boolean }
			}) => Effect.Effect<void>,
		) => {
			const directory = { away: false, older: false, reads: 0 }
			const revocations = { away: false }
			const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
				makeAssistantReply(model, null, "Done", 1, 1),
			)
			const watched = Layer.effect(
				TenantClient,
				Effect.map(TenantClient, (tenants) => ({
					...tenants,
					forTenant: (tenant: string) => {
						const own = tenants.forTenant(tenant)
						return {
							...own,
							sessionTokensNotBefore: (id: string) =>
								Effect.suspend(() =>
									revocations.away
										? Effect.die(new Error("The revocations are out of reach"))
										: own.sessionTokensNotBefore(id),
								),
						}
					},
					directory: {
						...tenants.directory,
						getDashboard: (hash: string) =>
							Effect.suspend(() =>
								directory.away
									? Effect.die(new Error("The directory is out of reach"))
									: tenants.directory.getDashboard(hash),
							).pipe(
								Effect.map((session) => {
									if (session === null || !directory.older) {
										return session
									}
									const { expires_at: _, ...known } = session
									return known as typeof session
								}),
							),
						oauthGrant: (command: Parameters<typeof tenants.directory.oauthGrant>[0]) =>
							Effect.map(tenants.directory.oauthGrant(command), (answer) =>
								directory.older && command.type === "standing" && answer !== null
									? (undefined as unknown as null)
									: answer,
							),
						activeMember: (workspace: string, id: string) =>
							Effect.suspend(() => {
								directory.reads += 1
								return directory.away
									? Effect.die(new Error("The directory is out of reach"))
									: tenants.directory.activeMember(workspace, id)
							}),
					},
				})),
			)
			return Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const admin = <A>(method: string, path: string, body?: unknown, status = 200) =>
						Effect.gen(function* () {
							const res = yield* sendRequest(apiFetch, {
								method,
								path,
								headers: AUTH_HEADERS,
								...(body === undefined ? {} : { body }),
							})
							const text = yield* Effect.promise(() => res.text())
							expect(res.status, text).toBe(status)
							return JSON.parse(text) as A
						})
					const member = yield* admin<{ readonly id: string }>(
						"POST",
						MEMBERS,
						{ identifier: "ada", display_name: "Ada", role: "member" },
						201,
					)
					const key = (body: Readonly<Record<string, string>>) =>
						Effect.map(
							admin<{ readonly secret: string }>("POST", "/v1/api_keys", body, 201),
							(created) => created.secret,
						)
					const memberKey = yield* key({
						name: "Ada",
						workspace_id: DEFAULT_WORKSPACE_ID,
						member_id: member.id,
					})
					const serviceKey = yield* key({ name: "Service", workspace_id: DEFAULT_WORKSPACE_ID })
					const { id: sessionId } = yield* createIdleSession(apiFetch)
					const mintWith = (apiKey: string, body: TokenBody = {}) =>
						Effect.gen(function* () {
							const res = yield* sendRequest(apiFetch, {
								method: "POST",
								path: `/v1/sessions/${sessionId}/token`,
								headers: bearer(apiKey),
								body,
							})
							expect(res.status).toBe(201)
							return (yield* Effect.promise(() => res.json())) as {
								readonly token: string
								readonly expires_at: string
							}
						})
					const tokenWith = (apiKey: string, scopes?: ReadonlyArray<string>) =>
						Effect.map(
							mintWith(apiKey, scopes === undefined ? {} : { scopes }),
							({ token }) => token,
						)
					const status = (token: string, method: string, body?: unknown) =>
						Effect.map(
							call(apiFetch, token, method, `/v1/sessions/${sessionId}/events`, body),
							(answer) => answer.status,
						)
					const services =
						yield* Effect.context<Effect.Services<ReturnType<typeof dashboardSession>>>()
					const dashboard = (command: Parameters<typeof dashboardSession>[0]) =>
						dashboardSession(command).pipe(Effect.provide(services))
					let signIns = 0
					const signIn = (credential: "sign-in" | "delegated") =>
						Effect.gen(function* () {
							const opened = yield* dashboard({ type: "open", key: memberKey })
							if (opened?.type !== "opened") {
								throw new Error("The member could not sign in")
							}
							signIns += 1
							const name = `${signIns}`
							const signOut = dashboard({
								type: "revoke",
								token: opened.token,
								id: opened.id,
							}).pipe(Effect.map((answer) => expect(answer).toEqual({ type: "revoked" })))
							if (credential === "sign-in") {
								return {
									credential: opened.token,
									renew: Effect.asVoid(dashboard({ type: "open", key: memberKey })),
									end: signOut,
									signOut,
								}
							}
							const exchange = (token: string, proof: string | null, round: string) =>
								dashboard({
									type: "exchange",
									token,
									binding: "client",
									proof,
									access: `cfoa_w_${round.padEnd(43, name)}`,
									refresh: `refresh-${name}-${round}`,
								}).pipe(Effect.map((answer) => expect(answer).toEqual({ type: "granted" })))
							expect(
								yield* dashboard({
									type: "authorize",
									token: opened.token,
									code: `code-${name}`,
									binding: "client",
									proof: "challenge",
								}),
							).toEqual({ type: "granted" })
							yield* exchange(`code-${name}`, "challenge", "a")
							return {
								credential: `cfoa_w_${"a".padEnd(43, name)}`,
								renew: exchange(`refresh-${name}-a`, null, "b"),
								end: Effect.asVoid(dashboard({ type: "invalidate", token: `refresh-${name}-a` })),
								signOut,
							}
						})
					yield* use({
						apiFetch,
						sessionId,
						tokenOf: (scopes) => tokenWith(memberKey, scopes),
						tokenFrom: (credential) =>
							Effect.flatMap(signIn(credential), (signed) => tokenWith(signed.credential)),
						signIn,
						mintWith,
						serviceToken: yield* tokenWith(serviceKey),
						demote: Effect.asVoid(admin("PATCH", `${MEMBERS}/${member.id}`, { role: "viewer" })),
						remove: Effect.asVoid(admin("DELETE", `${MEMBERS}/${member.id}`)),
						read: (token) => status(token, "GET"),
						send: (token) => status(token, "POST", message("Hi")),
						directory,
						revocations,
					})
				}).pipe(
					Effect.provide(tokenSigningFor(SECRET)),
					Effect.scoped,
					Effect.provide(
						Layer.mergeAll(watched, Layer.succeed(SseKeepaliveInterval, "50 millis")).pipe(
							Layer.provideMerge(layer),
						),
					),
					Effect.ensuring(Effect.promise(closeAll)),
				),
			)
		}

		it("stop when the member is removed, and leave the session and a service key's tokens alone", () =>
			withMember(({ apiFetch, sessionId, tokenOf, serviceToken, remove, read, send }) =>
				Effect.gen(function* () {
					const token = yield* tokenOf()
					expect([yield* read(token), yield* send(token)]).toEqual([200, 200])
					yield* remove
					expect([yield* read(token), yield* send(token)]).toEqual([401, 401])
					expect([yield* read(serviceToken), yield* send(serviceToken)]).toEqual([200, 200])
					const session = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${sessionId}`,
						headers: AUTH_HEADERS,
					})
					expect(yield* Effect.promise(() => session.json())).toMatchObject({ archived_at: null })
				}),
			))

		it.each(["sign-in", "delegated"] as const)(
			"stop when the member is removed, made with their %s credential",
			(credential) =>
				withMember(({ tokenFrom, remove, read, send }) =>
					Effect.gen(function* () {
						const token = yield* tokenFrom(credential)
						expect([yield* read(token), yield* send(token)]).toEqual([200, 200])
						yield* remove
						expect([yield* read(token), yield* send(token)]).toEqual([401, 401])
					}),
				),
		)

		it("stop when the member's role no longer allows their scopes, and go on when it does", () =>
			withMember(({ tokenOf, demote, read, send }) =>
				Effect.gen(function* () {
					const writes = yield* tokenOf()
					const reads = yield* tokenOf(["events:read"])
					yield* demote
					expect([yield* read(writes), yield* send(writes)]).toEqual([401, 401])
					expect(yield* read(reads)).toBe(200)
				}),
			))

		it.each([false, true])(
			"end the event streams they opened when the member is removed (revocations out of reach: %s)",
			(away) =>
				withMember(({ apiFetch, sessionId, tokenOf, remove, revocations }) =>
					Effect.gen(function* () {
						const stream = yield* sendRequest(apiFetch, {
							method: "GET",
							path: `/v1/sessions/${sessionId}/events/stream`,
							headers: bearer(yield* tokenOf(["events:read"])),
						})
						expect(stream.status).toBe(200)
						revocations.away = away
						yield* remove
						const ended = yield* Effect.promise(() => stream.text()).pipe(
							Effect.timeoutOption("3 seconds"),
						)
						expect(ended._tag).toBe("Some")
					}),
				),
		)

		it("answer 503 while the member cannot be looked up, which only their requests do", () =>
			withMember(({ tokenOf, serviceToken, read, directory }) =>
				Effect.gen(function* () {
					const token = yield* tokenOf()
					directory.reads = 0
					expect(yield* read(token)).toBe(200)
					expect(directory.reads).toBe(1)
					expect(yield* read(serviceToken)).toBe(200)
					expect(directory.reads).toBe(1)
					directory.away = true
					expect(yield* read(token)).toBe(503)
					expect(yield* read(serviceToken)).toBe(200)
					directory.away = false
					expect(yield* read(token)).toBe(200)
				}),
			))

		describe.each(["sign-in", "delegated"] as const)("made with a %s credential", (credential) => {
			it("stop when it ends, along with their streams, and leave those of another alone", () =>
				withMember(({ apiFetch, sessionId, signIn, mintWith, read, send }) =>
					Effect.gen(function* () {
						const ending = yield* signIn(credential)
						const other = yield* signIn(credential)
						const { token } = yield* mintWith(ending.credential)
						const { token: kept } = yield* mintWith(other.credential)
						const stream = yield* sendRequest(apiFetch, {
							method: "GET",
							path: `/v1/sessions/${sessionId}/events/stream`,
							headers: bearer(token),
						})
						expect(stream.status).toBe(200)
						yield* ending.end
						expect([yield* read(token), yield* send(token)]).toEqual([401, 401])
						expect([yield* read(kept), yield* send(kept)]).toEqual([200, 200])
						const ended = yield* Effect.promise(() => stream.text()).pipe(
							Effect.timeoutOption("3 seconds"),
						)
						expect(ended._tag).toBe("Some")
						yield* other.signOut
						expect(yield* read(kept)).toBe(401)
					}),
				))

			it("go on, along with their streams, when it is renewed", () =>
				withMember(({ apiFetch, sessionId, signIn, mintWith, read }) =>
					Effect.gen(function* () {
						const signed = yield* signIn(credential)
						const { token } = yield* mintWith(signed.credential)
						const stream = yield* sendRequest(apiFetch, {
							method: "GET",
							path: `/v1/sessions/${sessionId}/events/stream`,
							headers: bearer(token),
						})
						yield* signed.renew
						// The stream asks every 50 milliseconds.
						const ended = yield* Effect.promise(() => stream.text()).pipe(
							Effect.timeoutOption("500 millis"),
						)
						expect(ended._tag).toBe("None")
						expect(yield* read(token)).toBe(200)
					}),
				))

			it("say that they expire no later than it does", () =>
				withMember(({ signIn, mintWith }) =>
					Effect.gen(function* () {
						const before = yield* Clock.currentTimeMillis
						const { credential: from } = yield* signIn(credential)
						const long = yield* mintWith(from, { ttl_seconds: 86_400 })
						const after = yield* Clock.currentTimeMillis
						const left = Date.parse(long.expires_at)
						expect(left).toBeGreaterThan(before + 3_598_000)
						expect(left).toBeLessThanOrEqual(after + 3_600_000)
						const short = yield* mintWith(from, { ttl_seconds: 60 })
						expect(Date.parse(short.expires_at)).toBeLessThan(after + 62_000)
					}),
				))

			it("answer 503 while it cannot be looked up", () =>
				withMember(({ signIn, mintWith, read, directory }) =>
					Effect.gen(function* () {
						const { credential: from } = yield* signIn(credential)
						const { token } = yield* mintWith(from)
						directory.away = true
						expect(yield* read(token)).toBe(503)
						directory.away = false
						expect(yield* read(token)).toBe(200)
					}),
				))

			it("work, and still stop, with a directory on the release before", () =>
				withMember(({ signIn, mintWith, read, directory }) =>
					Effect.gen(function* () {
						directory.older = true
						const signed = yield* signIn(credential)
						const { token } = yield* mintWith(signed.credential)
						expect(yield* read(token)).toBe(200)
						yield* signed.end
						expect(yield* read(token)).toBe(401)
					}),
				))
		})
	})
})
