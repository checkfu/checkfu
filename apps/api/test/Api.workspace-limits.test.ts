import { DEFAULT_WORKSPACE_ID, WORKSPACE_HEADER } from "@checkfu/sdk/Schemas"
import { expect, it } from "@effect/vitest"
import * as Clock from "effect/Clock"
import type * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import { SessionId } from "@checkfu/domain/Session"
import { makeApiHandler } from "../src/Http/Router.ts"
import { FailedKeyLimiter } from "../src/Http/FailedAuthentication.ts"
import { WorkspaceRateLimiter } from "../src/Http/WorkspaceRateLimit.ts"
import type { WorkspaceRateLimiterService } from "../src/Http/WorkspaceRateLimit.ts"
import { SessionClient } from "../src/Session/SessionClient.ts"
import {
	AUTH_HEADERS,
	TEST_API_KEY,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

const idOf = (body: unknown) =>
	Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }))(body).id
const secretOf = (body: unknown) =>
	Schema.decodeUnknownSync(Schema.Struct({ secret: Schema.String }))(body).secret
const limitsOf = (body: unknown) =>
	Schema.decodeUnknownSync(
		Schema.Struct({
			limits: Schema.Struct({
				requests_per_minute: Schema.Finite,
				max_running_sessions: Schema.Finite,
				when_full: Schema.String,
			}),
		}),
	)(body).limits
const message = (text: string) => ({ type: "user.message", content: [{ type: "text", text }] })
const LIMITED = { status: 429, body: { error: { code: "workspace_concurrency_limited" } } }

type Call = (
	method: string,
	path: string,
	payload?: unknown,
	headers?: Readonly<Record<string, string>>,
) => Effect.Effect<Reply>

type Reply = { readonly status: number; readonly body: unknown; readonly retryAfter: string | null }

type Hosted = ReturnType<typeof makePiDurableTestLayer>

const inWorld = async (
	handler: Parameters<typeof makePiDurableTestLayer>[0],
	body: (call: Call, hosted: Hosted) => Effect.Effect<void, never, SessionClient>,
	limiter: WorkspaceRateLimiterService = WorkspaceRateLimiter.defaultValue(),
	failedKeys: Context.Service.Shape<typeof FailedKeyLimiter> = FailedKeyLimiter.defaultValue(),
): Promise<void> => {
	const base = makePiDurableTestLayer(handler)
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch: apiFetch } = yield* makeApiHandler.pipe(
					Effect.provideService(WorkspaceRateLimiter, limiter),
					Effect.provideService(FailedKeyLimiter, failedKeys),
				)
				yield* body(
					(method, path, payload, headers = AUTH_HEADERS) =>
						Effect.gen(function* () {
							const res = yield* sendRequest(apiFetch, {
								method,
								path,
								...(payload === undefined ? {} : { body: payload }),
								headers: { ...headers },
							})
							return {
								status: res.status,
								body: yield* Effect.promise(() => res.json()),
								retryAfter: res.headers.get("retry-after"),
							}
						}),
					base,
				)
			}).pipe(Effect.scoped, Effect.provide(base.layer)),
		)
	} finally {
		await base.closeAll()
	}
}

it("lets only the root key change a workspace's limits", { timeout: 30_000 }, async () => {
	await inWorld(
		async (model) => makeAssistantReply(model, null, "ok", 1, 1),
		(call) =>
			Effect.gen(function* () {
				const workspace = idOf((yield* call("POST", "/v1/workspaces", { name: "Alpha" })).body)
				const path = `/v1/workspaces/${workspace}`
				expect(limitsOf((yield* call("GET", path)).body)).toEqual({
					requests_per_minute: 3000,
					max_running_sessions: 100,
					when_full: "reject",
				})
				const key = yield* call("POST", "/v1/api_keys", { name: "alpha", workspace_id: workspace })
				const named = { ...AUTH_HEADERS, authorization: `Bearer ${secretOf(key.body)}` }
				const limits = { max_running_sessions: 1 }
				expect((yield* call("POST", path, { limits }, named)).status).toBe(403)
				expect((yield* call("POST", path, { limits: { requests_per_minute: 1234 } })).status).toBe(
					400,
				)
				const raised = yield* call("POST", path, { limits: { requests_per_minute: 60_000 } })
				expect(limitsOf(raised.body)).toEqual({
					requests_per_minute: 60_000,
					max_running_sessions: 100,
					when_full: "reject",
				})
				expect(limitsOf((yield* call("POST", path, { limits })).body)).toEqual({
					requests_per_minute: 60_000,
					max_running_sessions: 1,
					when_full: "reject",
				})
				const defaultPath = `/v1/workspaces/${DEFAULT_WORKSPACE_ID}`
				const fixedRate = { limits: { requests_per_minute: 15_000 } }
				expect((yield* call("POST", defaultPath, fixedRate)).status).toBe(400)
				expect(
					limitsOf((yield* call("POST", defaultPath, { limits })).body).max_running_sessions,
				).toBe(1)
			}),
	)
})

it("refuses unseen keys from an address that keeps sending wrong ones, and no one else", async () => {
	const failures = new Map<string, number>()
	await inWorld(
		async (model) => makeAssistantReply(model, null, "ok", 1, 1),
		(call) =>
			Effect.gen(function* () {
				const as = (key: string, address: string) =>
					Effect.map(
						call("GET", "/v1/agents", undefined, {
							...AUTH_HEADERS,
							authorization: `Bearer ${key}`,
							"cf-connecting-ip": address,
						}),
						({ status, retryAfter }) => ({ status, retryAfter }),
					)
				const wrong = (seed: string) => `cfk_${seed.repeat(43)}`
				const flooder = "192.0.2.1"
				expect((yield* as(TEST_API_KEY, flooder)).status).toBe(200)
				for (const seed of ["a", "b"]) {
					expect((yield* as(wrong(seed), flooder)).status).toBe(401)
				}
				expect((yield* as(wrong("c"), flooder)).status).toBe(429)
				expect(yield* as(wrong("d"), flooder)).toEqual({ status: 429, retryAfter: "60" })
				expect(failures.get(flooder)).toBe(3)
				expect((yield* as(TEST_API_KEY, flooder)).status).toBe(200)
				expect((yield* as(wrong("d"), "192.0.2.2")).status).toBe(401)
			}),
		undefined,
		{
			failed: (address) =>
				Effect.sync(() => {
					const count = (failures.get(address) ?? 0) + 1
					failures.set(address, count)
					return count <= 2
				}),
			lookUp: () => Effect.succeed(true),
		},
	)
})

it("still takes a right key from an address that sent too many wrong ones, for as many lookups as it is allowed", async () => {
	const failures: Array<string> = []
	let lookups = 0
	await inWorld(
		async (model) => makeAssistantReply(model, null, "ok", 1, 1),
		(call) =>
			Effect.gen(function* () {
				const as = (key: string, from: Readonly<Record<string, string>>) =>
					Effect.map(
						call("GET", "/v1/agents", undefined, {
							...AUTH_HEADERS,
							authorization: `Bearer ${key}`,
							...from,
						}),
						({ status }) => status,
					)
				const wrong = (seed: string) => `cfk_${seed.repeat(43)}`
				const make = Effect.map(call("POST", "/v1/api_keys", { name: "office" }), ({ body }) =>
					secretOf(body),
				)
				const office = { "cf-connecting-ip": "192.0.2.1" }
				const colleague = yield* make
				const late = yield* make

				for (let tries = 0; tries < 5; tries += 1) {
					expect(yield* as(wrong("a"), office)).toBe(401)
				}
				expect(failures).toEqual(["192.0.2.1"])
				yield* as(wrong("b"), office)
				expect(yield* as(wrong("c"), office)).toBe(429)
				expect(yield* as(wrong("c"), office)).toBe(429)
				expect(lookups).toBe(1)
				expect(yield* as(colleague, office)).toBe(200)
				expect(yield* as(late, office)).toBe(429)
				expect(yield* as(colleague, office)).toBe(200)

				const worker = (zone: string) => ({
					"cf-connecting-ip": "2a06:98c0:3600::103",
					"cf-worker": zone,
				})
				yield* as(wrong("d"), worker("one.example"))
				yield* as(wrong("e"), worker("one.example"))
				expect(yield* as(late, worker("one.example"))).toBe(429)
				expect(yield* as(late, worker("two.example"))).toBe(200)
			}),
		undefined,
		{
			failed: (address) =>
				Effect.sync(() => {
					failures.push(address)
					return failures.filter((each) => each === address).length < 2
				}),
			lookUp: () =>
				Effect.sync(() => {
					lookups += 1
					return lookups <= 2
				}),
		},
	)
})

for (const target of ["named", "default"] as const) {
	it(
		`refuses a turn past the ${target} workspace's running-session limit and admits it once a slot frees`,
		{ timeout: 60_000 },
		async () => {
			const held = Promise.withResolvers<void>()
			await inWorld(
				async (model) => {
					await held.promise
					return makeAssistantReply(model, null, "ok", 1, 1)
				},
				(call) =>
					Effect.gen(function* () {
						const workspace =
							target === "default"
								? DEFAULT_WORKSPACE_ID
								: idOf((yield* call("POST", "/v1/workspaces", { name: "Alpha" })).body)
						const headers = { ...AUTH_HEADERS, [WORKSPACE_HEADER]: workspace }
						const post = (path: string, payload?: unknown) => call("POST", path, payload, headers)
						const get = (path: string) => call("GET", path, undefined, headers)
						expect(
							(yield* call("POST", `/v1/workspaces/${workspace}`, {
								limits: { max_running_sessions: 1 },
							})).status,
						).toBe(200)
						const agent = idOf(
							(yield* post("/v1/agents", { name: "A", model: "gpt-4o-mini" })).body,
						)
						const environment_id = idOf((yield* post("/v1/environments", { name: "E" })).body)
						const first = idOf((yield* post("/v1/sessions", { agent, environment_id })).body)
						const second = idOf((yield* post("/v1/sessions", { agent, environment_id })).body)
						const send = (session: string, text: string) =>
							post(`/v1/sessions/${session}/events`, { events: [message(text)] })

						expect((yield* send(first, "Hold")).status).toBeLessThan(300)
						expect(yield* send(second, "Blocked")).toMatchObject(LIMITED)
						const created = yield* post("/v1/sessions", {
							agent,
							environment_id,
							initial_events: [message("Blocked")],
						})
						expect(created).toMatchObject(LIMITED)
						expect((yield* send(first, "Queued behind the held turn")).status).toBeLessThan(300)
						expect((yield* get(`/v1/sessions/${second}`)).body).toMatchObject({
							status: "idle",
							turn: 0,
						})

						held.resolve()
						const sessions = yield* SessionClient
						const admitted = yield* sessions
							.forSession(SessionId.make(first))
							.flushTenantOutbox()
							.pipe(
								Effect.andThen(send(second, "Admitted")),
								Effect.repeat({
									schedule: Schedule.spaced("20 millis"),
									times: 250,
									until: (res) => res.status < 300,
								}),
							)
						expect(admitted.status).toBeLessThan(300)
					}),
			)
		},
	)
}

it(
	"refuses a workspace's requests past its chosen per-minute ceiling with a retry hint",
	{ timeout: 30_000 },
	async () => {
		const seen: Array<readonly [string, number]> = []
		const blocked = new Set<string>()
		await inWorld(
			async (model) => makeAssistantReply(model, null, "ok", 1, 1),
			(call) =>
				Effect.gen(function* () {
					const workspace = idOf((yield* call("POST", "/v1/workspaces", { name: "Alpha" })).body)
					const headers = { ...AUTH_HEADERS, [WORKSPACE_HEADER]: workspace }
					const rate = { limits: { requests_per_minute: 15_000 } }
					expect((yield* call("POST", `/v1/workspaces/${workspace}`, rate)).status).toBe(200)
					expect((yield* call("GET", "/v1/agents", undefined, headers)).status).toBe(200)
					expect(seen.at(-1)).toEqual([workspace, 15_000])
					expect((yield* call("GET", "/v1/agents")).status).toBe(200)
					expect(seen.at(-1)).toEqual([DEFAULT_WORKSPACE_ID, 3000])

					blocked.add(workspace)
					const refused = yield* call("GET", "/v1/agents", undefined, headers)
					expect(refused).toMatchObject({
						status: 429,
						body: {
							error: {
								code: "workspace_rate_limited",
								message: `Workspace ${workspace} made more than 15000 requests in the last minute. Try again in 60 seconds.`,
							},
						},
						retryAfter: "60",
					})
					expect((yield* call("GET", "/v1/agents")).status).toBe(200)
				}),
			{
				admit: (workspaceId, requestsPerMinute) =>
					Effect.sync(() => {
						seen.push([workspaceId, requestsPerMinute])
						return !blocked.has(workspaceId)
					}),
			},
		)
	},
)

it(
	"holds an automation run's turn until the workspace has a free running-session slot",
	{ timeout: 60_000 },
	async () => {
		const held = Promise.withResolvers<void>()
		await inWorld(
			async (model) => {
				await held.promise
				return makeAssistantReply(model, null, "ok", 1, 1)
			},
			(call) =>
				Effect.gen(function* () {
					const limits = { max_running_sessions: 1 }
					const limitsPath = `/v1/workspaces/${DEFAULT_WORKSPACE_ID}`
					expect((yield* call("POST", limitsPath, { limits })).status).toBe(200)
					const agent = idOf(
						(yield* call("POST", "/v1/agents", { name: "A", model: "gpt-4o-mini" })).body,
					)
					const environment_id = idOf((yield* call("POST", "/v1/environments", { name: "E" })).body)
					const holder = idOf((yield* call("POST", "/v1/sessions", { agent, environment_id })).body)
					const sent = yield* call("POST", `/v1/sessions/${holder}/events`, {
						events: [message("Hold")],
					})
					expect(sent.status).toBeLessThan(300)
					const automation = idOf(
						(yield* call(
							"POST",
							"/v1/automations",
							{ name: "Report", agent, environment_id, initial_events: [message("Report")] },
							{ ...AUTH_HEADERS, "idempotency-key": "limit-automation" },
						)).body,
					)
					const started = yield* call("POST", `/v1/automations/${automation}/run`, undefined, {
						...AUTH_HEADERS,
						"idempotency-key": "limit-run",
					})
					expect(started.status).toBe(201)
					const run = yield* Schema.decodeUnknownEffect(
						Schema.Struct({ id: Schema.String, session_id: Schema.String }),
					)(started.body).pipe(Effect.orDie)
					yield* Effect.sleep("1500 millis")
					expect((yield* call("GET", `/v1/sessions/${run.session_id}`)).body).toMatchObject({
						status: "idle",
						turn: 0,
					})

					held.resolve()
					const holderSession = (yield* SessionClient).forSession(SessionId.make(holder))
					const answered = yield* holderSession.flushTenantOutbox().pipe(
						Effect.andThen(call("GET", `/v1/sessions/${run.session_id}`)),
						Effect.repeat({
							schedule: Schedule.spaced("100 millis"),
							times: 100,
							until: (res) =>
								Schema.is(
									Schema.Struct({ status: Schema.Literal("idle"), turn: Schema.Literal(1) }),
								)(res.body),
						}),
					)
					expect(answered.body).toMatchObject({ status: "idle", turn: 1 })
					expect((yield* call("GET", `/v1/automation_runs/${run.id}`)).body).toMatchObject({
						error: null,
					})
				}),
		)
	},
)

it(
	"counts a queued follow-up turn as running the moment it starts",
	{ timeout: 60_000 },
	async () => {
		const replies: Array<PromiseWithResolvers<void>> = [
			Promise.withResolvers<void>(),
			Promise.withResolvers<void>(),
		]
		let calls = 0
		await inWorld(
			async (model) => {
				const gate = replies[Math.min(calls++, replies.length - 1)]
				await gate?.promise
				return makeAssistantReply(model, null, "ok", 1, 1)
			},
			(call) =>
				Effect.gen(function* () {
					const limits = { max_running_sessions: 1 }
					const limitsPath = `/v1/workspaces/${DEFAULT_WORKSPACE_ID}`
					expect((yield* call("POST", limitsPath, { limits })).status).toBe(200)
					const agent = idOf(
						(yield* call("POST", "/v1/agents", { name: "A", model: "gpt-4o-mini" })).body,
					)
					const environment_id = idOf((yield* call("POST", "/v1/environments", { name: "E" })).body)
					const first = idOf((yield* call("POST", "/v1/sessions", { agent, environment_id })).body)
					const second = idOf((yield* call("POST", "/v1/sessions", { agent, environment_id })).body)
					const send = (session: string, text: string) =>
						call("POST", `/v1/sessions/${session}/events`, { events: [message(text)] })
					expect((yield* send(first, "One")).status).toBeLessThan(300)
					expect((yield* send(first, "Queued")).status).toBeLessThan(300)
					replies[0]?.resolve()
					yield* call("GET", `/v1/sessions/${first}`).pipe(
						Effect.repeat({
							schedule: Schedule.spaced("10 millis"),
							times: 500,
							until: (res) =>
								Schema.is(
									Schema.Struct({ status: Schema.Literal("running"), turn: Schema.Literal(2) }),
								)(res.body),
						}),
					)
					expect(yield* send(second, "Blocked")).toMatchObject(LIMITED)
					replies[1]?.resolve()
				}),
		)
	},
)

it(
	"frees a full workspace's slot within one alarm tick of the turn's end",
	{ timeout: 60_000 },
	async () => {
		await inWorld(
			async (model) => makeAssistantReply(model, null, "ok", 1, 1),
			(call, hosted) =>
				Effect.gen(function* () {
					const limits = { max_running_sessions: 1 }
					expect(
						(yield* call("POST", `/v1/workspaces/${DEFAULT_WORKSPACE_ID}`, { limits })).status,
					).toBe(200)
					const agent = idOf(
						(yield* call("POST", "/v1/agents", { name: "A", model: "gpt-4o-mini" })).body,
					)
					const environment_id = idOf((yield* call("POST", "/v1/environments", { name: "E" })).body)
					const first = idOf((yield* call("POST", "/v1/sessions", { agent, environment_id })).body)
					const second = idOf((yield* call("POST", "/v1/sessions", { agent, environment_id })).body)
					const send = (session: string, text: string) =>
						call("POST", `/v1/sessions/${session}/events`, { events: [message(text)] })
					expect((yield* send(first, "One")).status).toBeLessThan(300)
					yield* call("GET", `/v1/sessions/${first}`).pipe(
						Effect.repeat({
							schedule: Schedule.spaced("10 millis"),
							times: 500,
							until: (res) =>
								Schema.is(
									Schema.Struct({ status: Schema.Literal("idle"), turn: Schema.Literal(1) }),
								)(res.body),
						}),
					)
					const idleAt = yield* Clock.currentTimeMillis
					expect(yield* send(second, "Before the tick")).toMatchObject(LIMITED)
					const tick = idleAt + 500
					expect(hosted.sessionClient.scheduledAlarms.get(first)).toBeLessThanOrEqual(tick)
					yield* Effect.promise(() => hosted.sessionClient.controllerFor(first).fireAlarm(tick))
					expect((yield* send(second, "After the tick")).status).toBeLessThan(300)
				}),
		)
	},
)
