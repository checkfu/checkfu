import { NO_AGENT_TOOLS, NO_MCP_SERVERS } from "@checkfu/domain/Mcp"
import { AgentId, AgentVersionId, NO_AGENT_SUBAGENTS } from "@checkfu/domain/Agent"
import { EnvironmentId } from "@checkfu/domain/Environment"
import {
	encodeInitialMessages,
	encodeToolUseIds,
	messageContent,
	modelEventId,
	segmentKey,
	SessionId,
} from "@checkfu/domain/Session"
import {
	MAX_EVENTS_BODY_BYTES,
	MAX_MESSAGE_TEXT_LENGTH,
	MAX_PENDING_USER_MESSAGES,
	MAX_SESSION_BODY_BYTES,
	MAX_SESSION_EVENTS_PER_BATCH,
	MAX_SESSION_INITIAL_MESSAGES_BYTES,
} from "@checkfu/sdk/Limits"
import {
	DEFAULT_WORKSPACE_ID,
	MAX_SESSION_INITIAL_EVENTS,
	MAX_TITLE_LENGTH,
} from "@checkfu/sdk/Schemas"
import { describe, expect, it } from "@effect/vitest"
import * as DateTime from "effect/DateTime"
import * as Deferred from "effect/Deferred"
import * as Digest from "effect/crypto/Digest"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Logger from "effect/Logger"
import * as Option from "effect/Option"
import * as Queue from "effect/Queue"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import { SessionEvent, SessionEventTypes } from "../src/Http/Api.ts"
import { EVENTS_BODY_TOO_LARGE_MESSAGE, idempotentId } from "../src/Http/HttpHelpers.ts"
import {
	asInitialEvents,
	fullAsciiInitialMessages,
	mixedInitialMessagesAt,
} from "./helpers/SessionInitialMessages.ts"
import {
	SSE_CATCHUP_PAGE_SIZE,
	SseKeepaliveInterval,
	SseMaxConnectionDuration,
	makeApiHandler,
} from "../src/Http/Router.ts"
import { SessionPreviewSource } from "../src/Http/SessionPreviewSource.ts"
import { serializeSessionEvent } from "../src/Http/SessionsHandlers.ts"
import type { DomainSessionEvent } from "../src/Http/SessionsHandlers.ts"
import { conversationName } from "@checkfu/pi/session-protocol"
import type { PreviewPacket } from "@checkfu/pi/session-protocol"
import { HarnessLimits } from "../src/HarnessCall.ts"
import { SessionClient } from "../src/Session/SessionClient.ts"
import { SessionEventBus } from "../src/Session/SessionEventBus.ts"
import { SessionRunner } from "../src/Session/SessionRunner.ts"
import type { SessionRunnerService } from "../src/Session/SessionRunner.ts"
import {
	decodeSessionExtendedContext,
	EMPTY_PREVIEW_STATE,
} from "../src/Session/SessionSnapshotCodec.ts"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import {
	AUTH_HEADERS,
	createIdleSession,
	extractLastUserText,
	extractSystemText,
	makeApiTestClient,
	makeAssistantReply,
	makePiDurableTestLayer,
	readSseUntil,
	waitForSession,
	sendAndSettle,
	sendRequest,
} from "./helpers/ApiHarness.ts"
import type { SseEventData } from "./helpers/ApiHarness.ts"

const appendTestNotice = (
	runner: SessionRunnerService,
	sessionId: string,
	eventId: string,
	message: string,
) =>
	runner.appendAndPublish(sessionId, {
		eventId,
		turn: 0,
		type: "session.error",
		payload: {
			type: "session.error",
			error: { type: "test_notice", message, retry_status: { type: "retrying" } },
		},
	})

const offerPreview = (
	queue: Queue.Queue<PreviewPacket>,
	request: PreviewPacket["request"],
	id: string,
	text: string,
) =>
	Queue.offerAll(queue, [
		{ request, offset: 0, event: { type: "event_start", event: { type: "agent.message", id } } },
		{
			request,
			offset: 1,
			event: {
				type: "event_delta",
				event_id: id,
				delta: { type: "content_delta", index: 0, content: { type: "text", text } },
			},
		},
	])

it(
	"stores a session model spend limit with its admission, and changes it without starting a turn",
	{ timeout: 30_000, tags: ["acceptance"] },
	async () => {
		let providerCalls = 0
		const { layer, closeAll } = makePiDurableTestLayer(async (model) => {
			providerCalls += 1
			return makeAssistantReply(model, null, "Ready", 1, 1)
		})
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					const source = yield* createIdleSession(fetch)
					const read = (path: string) =>
						sendRequest(fetch, { method: "GET", path, headers: AUTH_HEADERS })
					const original = yield* read(`/v1/sessions/${source.id}`)
					const pinned = yield* Effect.promise(() => original.json()) as Effect.Effect<{
						readonly agent: { readonly id: string }
					}>
					const create = (amount: number) =>
						sendRequest(fetch, {
							method: "POST",
							path: "/v1/sessions",
							headers: { ...AUTH_HEADERS, "idempotency-key": "reading-list-spend-limit" },
							body: {
								agent: pinned.agent.id,
								environment_id: source.environment_id,
								model_spend_limit_micro_usd: amount,
							},
						})
					const response = yield* create(10_000)
					expect(response.status).toBe(201)
					const created = yield* Effect.promise(() => response.json()) as Effect.Effect<{
						readonly id: string
						readonly model_spend_limit_micro_usd: number
					}>
					expect(created.model_spend_limit_micro_usd).toBe(10_000)
					expect((yield* create(20_000)).status).toBe(409)
					const path = `/v1/sessions/${created.id}`
					const update = (limit: number | null, resource = path) =>
						sendRequest(fetch, {
							method: "POST",
							path: resource,
							headers: AUTH_HEADERS,
							body: { model_spend_limit_micro_usd: limit },
						})
					for (const limit of [10_000, 0, 200_000]) {
						const saved = yield* update(limit)
						expect(saved.status).toBe(200)
						expect(yield* Effect.promise(() => saved.json())).toMatchObject({
							id: created.id,
							type: "session",
							model_spend_limit_micro_usd: limit,
							status: "idle",
							turn: 0,
						})
						const current = yield* read(path)
						expect(yield* Effect.promise(() => current.json())).toMatchObject({
							id: created.id,
							model_spend_limit_micro_usd: limit,
						})
					}
					expect((yield* update(-1)).status).toBe(400)
					const clearedResponse = yield* update(null)
					expect(clearedResponse.status).toBe(200)
					expect(yield* Effect.promise(() => clearedResponse.json())).not.toHaveProperty(
						"model_spend_limit_micro_usd",
					)
					const cleared = yield* read(path)
					expect(yield* Effect.promise(() => cleared.json())).not.toHaveProperty(
						"model_spend_limit_micro_usd",
					)
					expect((yield* update(10_000, "/v1/sessions/sess_missing")).status).toBe(404)
					const archived = yield* sendRequest(fetch, {
						method: "POST",
						path: path + "/archive",
						headers: AUTH_HEADERS,
					})
					expect(archived.status).toBe(200)
					expect((yield* update(10_000)).status).toBe(409)
					expect(providerCalls).toBe(0)
				}).pipe(Effect.provide(layer), Effect.scoped),
			)
		} finally {
			await closeAll()
		}
	},
)

it(
	"stores a session's metadata and vault IDs, and updates its title and metadata while idle, while running, and not once archived",
	{ timeout: 30_000, tags: ["acceptance"] },
	async () => {
		let release: () => void = () => {}
		const released = new Promise<void>((resolve) => {
			release = resolve
		})
		let providerCalls = 0
		const { layer, closeAll } = makePiDurableTestLayer(async (model) => {
			providerCalls += 1
			await released
			return makeAssistantReply(model, null, "Done", 1, 1)
		})
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					const client = yield* makeApiTestClient(fetch)
					const agent = yield* client.agents.create({
						headers: {},
						payload: { name: "Tagged agent", model: "gpt-4o-mini" },
					})
					const environment = yield* client.environments.create({
						headers: {},
						payload: { name: "Tagged environment" },
					})
					const first = yield* client.vaults.create({
						headers: {},
						payload: { display_name: "First" },
					})
					const second = yield* client.vaults.create({
						headers: {},
						payload: { display_name: "Second" },
					})
					const plain = yield* client.sessions.create({
						headers: {},
						payload: { agent: agent.id, environment_id: environment.id },
					})
					expect(plain.metadata).toEqual({})
					expect(plain.vault_ids).toEqual([])

					const tagged = yield* client.sessions.create({
						headers: {},
						payload: {
							agent: agent.id,
							environment_id: environment.id,
							title: "Ticket 42",
							vault_ids: [second.id, first.id, second.id],
							metadata: { ticket: "42", user: "ada" },
						},
					})
					expect(tagged.metadata).toEqual({ ticket: "42", user: "ada" })
					expect(tagged.vault_ids).toEqual([second.id, first.id])
					const read = yield* client.sessions.get({ params: { session_id: tagged.id } })
					expect(read.metadata).toEqual({ ticket: "42", user: "ada" })
					expect(read.vault_ids).toEqual([second.id, first.id])

					const update = (session_id: string, body: unknown) =>
						sendRequest(fetch, {
							method: "POST",
							path: `/v1/sessions/${session_id}`,
							headers: AUTH_HEADERS,
							body,
						})
					const json = (response: Response) =>
						Effect.promise(() => response.json()) as Effect.Effect<{
							readonly title: string | null
							readonly metadata: Record<string, string>
							readonly vault_ids: ReadonlyArray<string>
							readonly status: string
						}>

					const renamed = yield* update(tagged.id, { title: "Ticket 43" })
					expect(renamed.status).toBe(200)
					expect(yield* json(renamed)).toMatchObject({
						title: "Ticket 43",
						metadata: { ticket: "42", user: "ada" },
						vault_ids: [second.id, first.id],
						status: "idle",
					})
					const patched = yield* update(tagged.id, {
						metadata: { user: null, team: "core" },
					})
					expect(patched.status).toBe(200)
					expect(yield* json(patched)).toMatchObject({
						title: "Ticket 43",
						metadata: { ticket: "42", team: "core" },
					})
					const cleared = yield* update(tagged.id, { title: null, metadata: null })
					expect(yield* json(cleared)).toMatchObject({ title: null, metadata: {} })
					const stored = yield* client.sessions.get({ params: { session_id: tagged.id } })
					expect(stored.title).toBeNull()
					expect(stored.metadata).toEqual({})
					expect(
						(yield* update(tagged.id, {
							metadata: Object.fromEntries(
								Array.from({ length: 17 }, (_, index) => [`key${index}`, "v"]),
							),
						})).status,
					).toBe(400)
					expect((yield* update("sess_missing", { title: "Nobody" })).status).toBe(404)

					const running = yield* client.sessions.create({
						headers: {},
						payload: {
							agent: agent.id,
							environment_id: environment.id,
							initial_events: [{ type: "user.message", content: [{ type: "text", text: "Go" }] }],
						},
					})
					expect(running.status).toBe("running")
					const midTurn = yield* update(running.id, { metadata: { phase: "working" } })
					expect(midTurn.status).toBe(200)
					expect(yield* json(midTurn)).toMatchObject({
						status: "running",
						metadata: { phase: "working" },
					})
					release()
					yield* waitForSession(
						fetch,
						running.id,
						(session) => session.status === "idle" && session.turn === 1,
					)
					const settled = yield* client.sessions.get({ params: { session_id: running.id } })
					expect(settled.metadata).toEqual({ phase: "working" })
					expect(providerCalls).toBe(1)

					const archived = yield* sendRequest(fetch, {
						method: "POST",
						path: `/v1/sessions/${tagged.id}/archive`,
						headers: AUTH_HEADERS,
					})
					expect(archived.status).toBe(200)
					expect((yield* update(tagged.id, { title: "Too late" })).status).toBe(409)
				}).pipe(Effect.provide(layer), Effect.scoped),
			)
		} finally {
			await closeAll()
		}
	},
)

type SessionBody = { readonly overrides?: object; readonly runtime?: object }

describe("Session agent overrides", () => {
	it("runs a first turn on the model chosen just before the turn was claimed, and records it on the turn", async () => {
		let change = true
		const { layer, closeAll, requests } = makePiDurableTestLayer(
			async (model) => makeAssistantReply(model, null, "ok", 1, 1),
			{
				wrapSessionClient: (client) => ({
					forSession: (id) => {
						const stub = client.forSession(id)
						return {
							...stub,
							submitUserInput: (input) => {
								if (!change) {
									return stub.submitUserInput(input)
								}
								change = false
								return Effect.andThen(
									stub.selectRuntime({ harness: "pi", model: { id: "claude-sonnet-5-5" } }),
									stub.submitUserInput(input),
								)
							},
						}
					},
				}),
			},
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const sessions = yield* SessionClient
					const post = (path: string, body: unknown) =>
						sendRequest(apiFetch, { method: "POST", path, headers: AUTH_HEADERS, body }).pipe(
							Effect.flatMap((res) => Effect.promise(() => res.json())),
							Effect.map((created) => created as { readonly id: string }),
						)
					const agent = yield* post("/v1/agents", { name: "Agent", model: "gpt-4o-mini" })
					const environment = yield* post("/v1/environments", { name: "Env" })
					const { id } = yield* post("/v1/sessions", {
						agent: agent.id,
						environment_id: environment.id,
						initial_events: [{ type: "user.message", content: messageContent("Go") }],
					})
					yield* waitForSession(
						apiFetch,
						id,
						(session) => session.status === "idle" && session.turn === 1,
					)

					expect(change).toBe(false)
					expect(requests.at(-1)).toMatchObject({ modelId: "claude-sonnet-5-5" })
					const running = yield* sessions
						.forSession(id)
						.listEvents({ limit: 100, order: "asc", types: ["session.status_running"] })
					expect(running.data.map((row) => JSON.parse(row.payloadJson) as unknown)).toEqual([
						expect.objectContaining({
							turn: 1,
							runtime: { harness: "pi", model: { id: "claude-sonnet-5-5" }, generation: 1 },
						}),
					])
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("runs the model, effort and system prompt chosen at create and reports them", async () => {
		let held = Promise.resolve()
		const { layer, closeAll, requests } = makePiDurableTestLayer(async (model) => {
			await held
			return makeAssistantReply(model, null, "ok", 1, 1)
		})
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const json = (res: Response) => Effect.promise(() => res.json())
					const post = (path: string, body: unknown) =>
						sendRequest(apiFetch, { method: "POST", path, headers: AUTH_HEADERS, body })
					const agent = (yield* json(
						yield* post("/v1/agents", {
							name: "Agent",
							model: { id: "gpt-4o-mini", effort: "high" },
							system: "Agent system.",
							max_tool_calls_per_turn: 3,
						}),
					)) as { readonly id: string }
					const environment = (yield* json(yield* post("/v1/environments", { name: "Env" }))) as {
						readonly id: string
					}
					const create = (overrides: unknown, initial: boolean) =>
						post("/v1/sessions", {
							agent: { type: "agent", id: agent.id, overrides },
							environment_id: environment.id,
							...(initial
								? { initial_events: [{ type: "user.message", content: messageContent("Go") }] }
								: {}),
						})

					const started = yield* create(
						{ model: "claude-sonnet-5-5", effort: "low", system: "Session system." },
						true,
					)
					expect(started.status).toBe(201)
					const startedBody = (yield* json(started)) as { readonly id: string }
					yield* waitForSession(
						apiFetch,
						startedBody.id,
						(session) => session.status === "idle" && session.turn === 1,
					)
					expect(requests.at(-1)).toMatchObject({
						modelId: "claude-sonnet-5-5",
						effort: "low",
						system: "Session system.",
					})
					const read = yield* json(
						yield* sendRequest(apiFetch, {
							method: "GET",
							path: `/v1/sessions/${startedBody.id}`,
							headers: AUTH_HEADERS,
						}),
					)
					expect((read as SessionBody).runtime).toBeUndefined()
					expect(read).toMatchObject({
						overrides: {
							model: { id: "claude-sonnet-5-5" },
							effort: "low",
							system: "Session system.",
						},
						agent: { system: "Agent system.", model: { id: "gpt-4o-mini", effort: "high" } },
					})

					expect(
						(yield* post(`/v1/sessions/${startedBody.id}/runtime`, { model: "gpt-4o-mini" }))
							.status,
					).toBe(200)
					expect(
						(yield* post(`/v1/sessions/${startedBody.id}/events`, {
							events: [{ type: "user.message", content: messageContent("Again") }],
						})).ok,
					).toBe(true)
					yield* waitForSession(
						apiFetch,
						startedBody.id,
						(session) => session.status === "idle" && session.turn === 2,
					)
					expect(requests.at(-1)).toMatchObject({
						modelId: "gpt-4o-mini",
						effort: "low",
						system: "Session system.",
					})

					const turnWith = (effort: unknown, turn: number) =>
						Effect.gen(function* () {
							const updated = yield* post(`/v1/sessions/${startedBody.id}`, { effort })
							expect(updated.status).toBe(200)
							const { promise, resolve } = Promise.withResolvers<void>()
							held = promise
							yield* post(`/v1/sessions/${startedBody.id}/events`, {
								events: [{ type: "user.message", content: messageContent("Once more") }],
							})
							expect(
								(yield* post(`/v1/sessions/${startedBody.id}`, { effort: "max" })).status,
							).toBe(409)
							resolve()
							yield* waitForSession(
								apiFetch,
								startedBody.id,
								(session) => session.status === "idle" && session.turn === turn,
							)
							return (yield* json(updated)) as SessionBody
						})
					expect((yield* turnWith("xhigh", 3)).overrides).toMatchObject({ effort: "xhigh" })
					expect(requests.at(-1)).toMatchObject({ effort: "xhigh", system: "Session system." })
					expect((yield* turnWith(null, 4)).overrides).not.toHaveProperty("effort")
					expect(requests.at(-1)).toMatchObject({ effort: "high", system: "Session system." })

					const idle = yield* create({ system: null }, false)
					expect(idle.status).toBe(201)
					const idleBody = (yield* json(idle)) as SessionBody & { readonly id: string }
					expect(idleBody.overrides).toEqual({ system: null })
					expect(idleBody.runtime).toBeUndefined()
					expect(
						(yield* post(`/v1/sessions/${idleBody.id}/events`, {
							events: [{ type: "user.message", content: messageContent("Hi") }],
						})).ok,
					).toBe(true)
					yield* waitForSession(
						apiFetch,
						idleBody.id,
						(session) => session.status === "idle" && session.turn === 1,
					)
					expect(requests.at(-1)).toMatchObject({
						modelId: "gpt-4o-mini",
						effort: "high",
						system: null,
					})

					const backedUp = yield* create(
						{ model: { id: "gpt-4o-mini", fallbacks: [{ id: "claude-sonnet-5-5" }] } },
						true,
					)
					const backedUpBody = (yield* json(backedUp)) as SessionBody & { readonly id: string }
					expect(backedUpBody.overrides).toEqual({
						model: { id: "gpt-4o-mini", fallbacks: [{ id: "claude-sonnet-5-5" }] },
					})
					yield* waitForSession(
						apiFetch,
						backedUpBody.id,
						(session) => session.status === "idle" && session.turn === 1,
					)
					expect(requests.at(-1)).toMatchObject({
						modelId: "gpt-4o-mini",
						fallbacks: [{ provider: "anthropic", modelId: "claude-sonnet-5-5" }],
						maxToolCalls: 3,
					})
					expect(
						(yield* create(
							{ model: { id: "gpt-4o-mini", fallbacks: [{ id: "not-a-model" }] } },
							false,
						)).status,
					).toBe(400)

					const keyless = yield* create(
						{ model: { id: "gpt-4o-mini", fallbacks: [{ id: "openrouter/claude-sonnet-5-5" }] } },
						false,
					)
					expect(keyless.status).toBe(400)

					const unsupported = yield* create({ model: "not-a-model" }, false)
					expect(unsupported.status).toBe(400)

					const plain = (yield* json(
						yield* post("/v1/sessions", { agent: agent.id, environment_id: environment.id }),
					)) as SessionBody
					expect(plain.overrides).toBeUndefined()
					expect(plain.runtime).toBeUndefined()
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})
})

describe("Turn usage on the event stream", () => {
	it("reports each turn's own model usage on the idle event that ends it", async () => {
		const { layer, closeAll, requests } = makePiDurableTestLayer(async (model) =>
			requests.length === 1
				? makeAssistantReply(model, null, "first", 7, 3)
				: makeAssistantReply(model, null, "second", 11, 5),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const json = (res: Response) => Effect.promise(() => res.json())
					const post = (path: string, body: unknown) =>
						sendRequest(apiFetch, { method: "POST", path, headers: AUTH_HEADERS, body })
					const agent = (yield* json(
						yield* post("/v1/agents", { name: "Agent", model: "gpt-4o-mini" }),
					)) as { readonly id: string }
					const environment = (yield* json(yield* post("/v1/environments", { name: "Env" }))) as {
						readonly id: string
					}
					const session = (yield* json(
						yield* post("/v1/sessions", { agent: agent.id, environment_id: environment.id }),
					)) as { readonly id: string }
					for (const [turn, text] of [
						[1, "One"],
						[2, "Two"],
					] as const) {
						yield* post(`/v1/sessions/${session.id}/events`, {
							events: [{ type: "user.message", content: messageContent(text) }],
						})
						yield* waitForSession(
							apiFetch,
							session.id,
							(read) => read.status === "idle" && read.turn === turn,
						)
					}
					const listed = (yield* json(
						yield* sendRequest(apiFetch, {
							method: "GET",
							path: `/v1/sessions/${session.id}/events`,
							headers: AUTH_HEADERS,
						}),
					)) as {
						readonly data: ReadonlyArray<{
							readonly type: string
							readonly turn?: number
							readonly usage?: unknown
							readonly model_usage?: unknown
						}>
					}
					expect(
						listed.data
							.filter(({ type }) => type === "span.model_request_end")
							.map(({ model_usage }) => model_usage),
					).toEqual([
						{ input_tokens: 7, output_tokens: 3 },
						{ input_tokens: 11, output_tokens: 5 },
					])
					expect(
						listed.data
							.filter(({ type }) => type === "session.status_idle")
							.map(({ turn, usage }) => ({ turn, usage })),
					).toEqual([
						{ turn: 1, usage: { input_tokens: 7, output_tokens: 3 } },
						{ turn: 2, usage: { input_tokens: 11, output_tokens: 5 } },
					])
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})
})

describe("Session tool overrides", () => {
	it("runs the tools chosen at create or by an idle update, and refuses an ended session", async () => {
		const { layer, closeAll, requests } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 1, 1),
		)
		const tool = (name: string) => ({
			type: "custom",
			name,
			description: `Runs ${name}`,
			input_schema: { type: "object", properties: {} },
		})
		const toolNames = (request: { readonly tools?: string } | undefined) =>
			(JSON.parse(request?.tools ?? "[]") as ReadonlyArray<{ readonly name: string }>).map(
				({ name }) => name,
			)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const json = (res: Response) =>
						Effect.promise(
							() =>
								res.json() as Promise<{
									readonly id: string
									readonly overrides?: object
									readonly agent?: object
								}>,
						)
					const post = (path: string, body: unknown) =>
						sendRequest(apiFetch, { method: "POST", path, headers: AUTH_HEADERS, body })
					const agent = yield* json(
						yield* post("/v1/agents", {
							name: "Agent",
							model: "gpt-4o-mini",
							tools: [tool("agent_lookup")],
						}),
					)
					const environment = yield* json(yield* post("/v1/environments", { name: "Env" }))
					const turn = (id: string, text: string, number: number) =>
						Effect.gen(function* () {
							expect(
								(yield* post(`/v1/sessions/${id}/events`, {
									events: [{ type: "user.message", content: messageContent(text) }],
								})).ok,
							).toBe(true)
							yield* waitForSession(
								apiFetch,
								id,
								(session) => session.status === "idle" && session.turn === number,
							)
							return toolNames(requests.at(-1))
						})

					const created = yield* post("/v1/sessions", {
						agent: {
							type: "agent",
							id: agent.id,
							overrides: { tools: [tool("session_lookup")] },
						},
						environment_id: environment.id,
					})
					expect(created.status).toBe(201)
					const session = yield* json(created)
					const id = session.id
					expect(session.overrides).toMatchObject({ tools: [{ name: "session_lookup" }] })
					expect(session.agent).toMatchObject({ tools: [{ name: "agent_lookup" }] })
					expect(yield* turn(id, "First", 1)).toEqual(["session_lookup"])

					const missing = yield* post(`/v1/sessions/${id}`, {
						tools: [{ type: "mcp_toolset", mcp_server_name: "docs" }],
					})
					expect(missing.status).toBe(400)

					const servers = yield* post(`/v1/sessions/${id}`, {
						mcp_servers: [{ type: "url", name: "docs", url: "https://docs.example/mcp" }],
						tools: [{ type: "mcp_toolset", mcp_server_name: "docs" }, tool("second_lookup")],
					})
					expect(servers.status).toBe(200)
					expect(yield* json(servers)).toMatchObject({
						overrides: {
							mcp_servers: [{ name: "docs", url: "https://docs.example/mcp" }],
							tools: [{ type: "mcp_toolset" }, { name: "second_lookup" }],
						},
						mcp_server_credentials: [],
					})

					const reverted = yield* post(`/v1/sessions/${id}`, { mcp_servers: null, tools: null })
					expect(reverted.status).toBe(200)
					expect((yield* json(reverted)).overrides).toBeUndefined()
					expect(yield* turn(id, "Second", 2)).toEqual(["agent_lookup"])

					expect((yield* post(`/v1/sessions/${id}/archive`, {})).status).toBe(200)
					const ended = yield* post(`/v1/sessions/${id}`, { tools: [tool("late_lookup")] })
					expect(ended.status).toBe(409)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})
})

describe("Session missing resource isolation", () => {
	it("keeps nonexistent sessions out of reads, archives, and listing pages", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const active = yield* createIdleSession(apiFetch)
					const archived = yield* createIdleSession(apiFetch)
					const call = (method: string, path: string) =>
						sendRequest(apiFetch, { method, path, headers: AUTH_HEADERS })
					expect((yield* call("POST", `/v1/sessions/${archived.id}/archive`)).status).toBe(200)
					const id = SessionId.make("sess_never_created")
					const path = `/v1/sessions/${id}`

					for (const suffix of [
						"",
						"/events",
						"/events/stream",
						"/outputs",
						"/outputs/history",
						"/resources",
					]) {
						const response = yield* call("GET", path + suffix)
						expect(response.status, suffix || "session").toBe(404)
					}
					expect((yield* call("POST", `${path}/archive`)).status).toBe(404)

					for (const includeArchived of [false, true]) {
						const seen: Array<string> = []
						let page: string | null = null
						do {
							const query = new URLSearchParams({
								limit: "1",
								include_archived: String(includeArchived),
								...(page === null ? {} : { page }),
							})
							const listed = yield* call("GET", `/v1/sessions?${query}`)
							expect(listed.status).toBe(200)
							const decoded = (yield* Effect.promise(() => listed.json())) as {
								readonly data: ReadonlyArray<{ readonly id: string }>
								readonly next_page: string | null
							}
							seen.push(...decoded.data.map(({ id }) => id))
							page = decoded.next_page
						} while (page !== null)
						expect(seen.toSorted()).toEqual(
							(includeArchived ? [active.id, archived.id] : [active.id]).toSorted(),
						)
					}
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})
})

describe("Session event batching, interrupts, and SSE streaming", () => {
	it("publishes a tool result's machine time once with the setup it waited for, none for a call that used no machine, and debits a machine-time budget", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "unused", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const runner = yield* SessionRunner
					const { fetch: apiFetch } = yield* makeApiHandler
					const session = yield* createIdleSession(apiFetch)
					const id = SessionId.make(session.id)
					const result = (call: string, machine?: { started_at: string; duration_ms: number }) => ({
						eventId: `sevt_${id}_tool_${call}_result`,
						turn: 1,
						type: "agent.tool_result",
						payload: {
							type: "agent.tool_result",
							tool_use_id: call,
							content: [{ type: "text", text: "[Stopped after 1 seconds.]" }],
							is_error: true,
							...(machine === undefined ? {} : { machine }),
						},
					})
					const created = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/budgets",
						headers: AUTH_HEADERS,
						body: {
							name: "Machine time",
							scope_kind: "session",
							scope_resource_id: id,
							metric: "machine_ms",
							window_kind: "lifetime",
							hard_limit: 1000,
							action: "block",
						},
					})
					expect(created.status).toBe(201)
					const budget = (yield* Effect.promise(() => created.json())) as {
						id: string
						metric: string
					}
					expect(budget.metric).toBe("machine_ms")
					const machine = {
						started_at: "2026-01-01T00:00:00.000Z",
						duration_ms: 1004,
						setup_ms: 96,
					}
					yield* runner.appendAndPublish(id, result("tu_1_1", machine))
					yield* runner.appendAndPublish(id, result("tu_1_1", { ...machine, duration_ms: 9 }))
					yield* runner.appendAndPublish(id, result("tu_1_2"))
					const listed = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${id}/events?types%5B%5D=agent.tool_result`,
						headers: AUTH_HEADERS,
					})
					const { data } = (yield* Effect.promise(() => listed.json())) as {
						data: ReadonlyArray<{ machine?: object; is_error: boolean }>
					}
					expect(data.map((event) => [event.is_error, event.machine])).toEqual([
						[true, machine],
						[true, undefined],
					])
					yield* (yield* SessionClient).forSession(id).flushTenantOutbox()
					const usage = yield* (yield* TenantClient)
						.forTenant(DEFAULT_WORKSPACE_ID)
						.listUsageLedgerRows({ workspace_id: DEFAULT_WORKSPACE_ID, session_id: id })
					expect(usage.machine_ms).toBe(1100)
					const debited = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/budgets/${budget.id}`,
						headers: AUTH_HEADERS,
					})
					expect(yield* Effect.promise(() => debited.json())).toMatchObject({
						spent_units: 1100,
						hard_threshold_reached: true,
					})
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("answers the time a turn spent running as the usage's agent time", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "unused", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const runner = yield* SessionRunner
					const { fetch: apiFetch } = yield* makeApiHandler
					const session = yield* createIdleSession(apiFetch)
					const id = SessionId.make(session.id)
					yield* runner.appendAndPublish(id, {
						eventId: `sevt_${id}_running`,
						turn: 1,
						type: "session.status_running",
						payload: { type: "session.status_running", turn: 1 },
					})
					yield* Effect.sleep("50 millis")
					yield* runner.appendAndPublish(id, {
						eventId: `sevt_${id}_idle`,
						turn: 1,
						type: "session.status_idle",
						payload: { type: "session.status_idle", turn: 1, stop_reason: { type: "end_turn" } },
					})
					yield* (yield* SessionClient).forSession(id).flushTenantOutbox()
					const usage = yield* (yield* TenantClient)
						.forTenant(DEFAULT_WORKSPACE_ID)
						.listUsageLedgerRows({ workspace_id: DEFAULT_WORKSPACE_ID, session_id: id })
					expect(usage.machine_ms).toBe(0)
					expect(usage.agent_ms).toBeGreaterThanOrEqual(40)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it.each<{
		readonly name: string
		readonly deltas: boolean
		readonly interrupted?: boolean
	}>([
		{ name: "streaming previews with event_deltas[]=agent.message", deltas: true },
		{ name: "the client omits deltas", deltas: false },
		{ name: "an interrupted request", deltas: true, interrupted: true },
	])(
		"orders preview and committed frames on live SSE when $name",
		async ({ deltas, interrupted = false }) => {
			const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
				makeAssistantReply(model, null, "unused", 1, 1),
			)
			try {
				await Effect.runPromise(
					Effect.gen(function* () {
						const sessions = yield* SessionClient
						const runner = yield* SessionRunner
						const queue = yield* Queue.bounded<PreviewPacket>(16)
						const liveStart = yield* Deferred.make<void>()
						const packetsReceived = yield* Deferred.make<void>()
						const shown = yield* Deferred.make<void>()
						const { fetch: apiFetch } = yield* makeApiHandler
						const session = yield* createIdleSession(apiFetch)
						const id = SessionId.make(session.id)
						const stub = sessions.forSession(id)
						const requestId = `${segmentKey(id, 1, 1)}:req:1`
						const draftId = modelEventId(id, 1, 1000, "agent.message")

						let subscriptions = 0
						const { fetch: sseFetch } = yield* makeApiHandler.pipe(
							Effect.provideService(SessionPreviewSource, () => {
								subscriptions += 1
								return Stream.fromQueue(queue).pipe(
									Stream.tap((packet) =>
										packet.offset === 1
											? Deferred.succeed(packetsReceived, undefined)
											: Effect.void,
									),
								)
							}),
						)
						const response = yield* sendRequest(sseFetch, {
							method: "GET",
							path: `/v1/sessions/${id}/events/stream${deltas ? "?event_deltas%5B%5D=agent.message" : ""}`,
							headers: AUTH_HEADERS,
						})
						expect(response.status).toBe(200)
						const read = yield* Effect.forkScoped(
							Effect.promise(() =>
								readSseUntil(response, (event) => {
									if (event.type === "span.model_request_start") {
										Deferred.doneUnsafe(liveStart, Effect.void)
									}
									if (event.type === "event_delta") {
										Deferred.doneUnsafe(shown, Effect.void)
									}
									return event.type === "session.archived"
								}),
							),
						)
						yield* stub.applyAction({ type: "start_turn", runId: "run_preview_1" })
						const details = yield* stub.getDetails()
						const ext = decodeSessionExtendedContext(details.system_context_json)
						yield* stub.patchDetails({
							system_context_json: JSON.stringify({
								...ext,
								preview: {
									...EMPTY_PREVIEW_STATE,
									...(interrupted ? { stopped_request_id: requestId } : { request_id: requestId }),
								},
							}),
						})
						yield* runner.appendAndPublish(id, {
							eventId: "sevt_preview_start",
							turn: 1,
							type: "span.model_request_start",
							payload: {
								type: "span.model_request_start",
								model_request_start_id: requestId,
							},
						})
						yield* Deferred.await(liveStart).pipe(Effect.timeout("5 seconds"))
						yield* offerPreview(queue, { turn: 1, segment: 1 }, draftId, "Fresh preview")
						const expectedPreview = deltas && !interrupted
						if (deltas) {
							yield* Deferred.await(packetsReceived).pipe(Effect.timeout("5 seconds"))
						}
						yield* Deferred.await(shown).pipe(
							Effect.timeoutOption(expectedPreview ? "2 seconds" : "50 millis"),
						)
						yield* runner.appendAndPublish(id, {
							eventId: draftId,
							turn: 1,
							type: "agent.message",
							payload: {
								type: "agent.message",
								content: [{ type: "text", text: "Fresh preview" }],
								preview_origin: { turn: 1, started_at: 1000 },
							},
						})
						yield* runner.appendAndPublish(id, {
							eventId: "sevt_preview_end",
							turn: 1,
							type: "span.model_request_end",
							payload: {
								type: "span.model_request_end",
								model_request_start_id: requestId,
								model_usage: { input_tokens: 0, output_tokens: 0 },
								is_error: false,
							},
						})
						yield* runner.appendAndPublish(id, {
							eventId: "sevt_preview_archived",
							turn: 1,
							type: "session.archived",
							payload: { type: "session.archived" },
						})
						const frames = yield* Fiber.join(read).pipe(Effect.timeout("5 seconds"))
						expect(frames.map(({ event }) => event)).toEqual([
							"span.model_request_start",
							...(expectedPreview ? ["event_start", "event_delta"] : []),
							"agent.message",
							"span.model_request_end",
							"session.archived",
						])
						expect(
							frames.filter(({ event }) => event === "event_start" || event === "event_delta"),
						).toMatchObject(
							expectedPreview
								? [
										{ data: { event: { id: draftId } } },
										{ data: { event_id: draftId, delta: { content: { text: "Fresh preview" } } } },
									]
								: [],
						)
						expect(subscriptions).toBe(deltas ? 1 : 0)
					}).pipe(Effect.scoped, Effect.provide(layer)),
				)
			} finally {
				await closeAll()
			}
		},
		30_000,
	)

	it("routes previews to each Pi Session while streaming committed events", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "unused", 1, 1),
		)
		const subscriptions: Array<readonly [string, string]> = []
		const decodeId = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }))
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler.pipe(
						Effect.provideService(SessionPreviewSource, (sessionId, harness) => {
							subscriptions.push([sessionId, harness])
							return Stream.never
						}),
					)
					const first = yield* createIdleSession(apiFetch)
					const create = (path: string, body: Record<string, string>) =>
						Effect.gen(function* () {
							const response = yield* sendRequest(apiFetch, {
								method: "POST",
								path,
								headers: AUTH_HEADERS,
								body,
							})
							expect(response.status).toBe(201)
							return decodeId(yield* Effect.promise(() => response.json())).id
						})
					const agent = yield* create("/v1/agents", {
						name: "Second Pi previews",
						model: "anthropic/claude-sonnet-5-5",
					})
					const second = yield* create("/v1/sessions", {
						agent,
						environment_id: first.environment_id,
					})
					for (const id of [first.id, second]) {
						const stream = yield* sendRequest(apiFetch, {
							method: "GET",
							path: `/v1/sessions/${id}/events/stream?event_deltas%5B%5D=agent.message`,
							headers: AUTH_HEADERS,
						})
						expect(stream.status).toBe(200)
						const read = yield* Effect.forkScoped(
							Effect.promise(() =>
								readSseUntil(stream, (event) => event.type === "session.archived"),
							),
						)
						const archived = yield* sendRequest(apiFetch, {
							method: "POST",
							path: `/v1/sessions/${id}/archive`,
							headers: AUTH_HEADERS,
						})
						expect(archived.status).toBe(200)
						expect((yield* Fiber.join(read)).map(({ event }) => event)).toContain(
							"session.archived",
						)
					}
					expect(subscriptions).toEqual([
						[first.id, "pi"],
						[second, "pi"],
					])
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	}, 30_000)

	it("streams committed events while waiting for the pinned Agent version before subscribing to Pi previews", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "unused", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const tenants = yield* TenantClient
					const runner = yield* SessionRunner
					const waiting = yield* Deferred.make<void>()
					const projected = yield* Deferred.make<void>()
					const subscribed = yield* Deferred.make<string>()
					let delayed = false
					const wrappedTenants: typeof tenants = {
						...tenants,
						forTenant: (tenantId) => {
							const stub = tenants.forTenant(tenantId)
							return {
								...stub,
								getAgentVersionV2: (agentId, version) =>
									delayed
										? Deferred.succeed(waiting, undefined).pipe(
												Effect.andThen(Deferred.await(projected)),
												Effect.andThen(stub.getAgentVersionV2(agentId, version)),
											)
										: stub.getAgentVersionV2(agentId, version),
							}
						},
					}
					const { fetch: apiFetch } = yield* makeApiHandler.pipe(
						Effect.provideService(TenantClient, wrappedTenants),
						Effect.provideService(SessionPreviewSource, (id) => {
							Deferred.doneUnsafe(subscribed, Effect.succeed(id))
							return Stream.empty
						}),
					)
					const session = yield* createIdleSession(apiFetch)
					const id = SessionId.make(session.id)
					yield* appendTestNotice(runner, id, "preview-projection-notice", "Already committed")
					delayed = true
					const path = `/v1/sessions/${session.id}`
					const response = yield* sendRequest(apiFetch, {
						method: "GET",
						path: path + "/events/stream?event_deltas%5B%5D=agent.message",
						headers: AUTH_HEADERS,
					})
					expect(response.status).toBe(200)
					const body = response.body
					if (body === null) {
						throw new Error("Expected SSE response body stream")
					}
					const reader = yield* Effect.acquireRelease(
						Effect.sync(() => body.getReader()),
						(reader) => Effect.promise(() => reader.cancel()),
					)
					let received = ""
					while (!received.includes("event: session.error")) {
						const next = yield* Effect.promise(() => reader.read()).pipe(
							Effect.timeout("10 seconds"),
						)
						expect(next.done).toBe(false)
						received += new TextDecoder().decode(next.value)
					}
					yield* Deferred.await(waiting).pipe(Effect.timeout("10 seconds"))
					expect(Deferred.isDoneUnsafe(subscribed)).toBe(false)
					delayed = false
					yield* Deferred.succeed(projected, undefined)
					expect(yield* Deferred.await(subscribed).pipe(Effect.timeout("10 seconds"))).toBe(
						session.id,
					)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	}, 30_000)

	it("subscribes to the admitted Pi generation when a turn starts during event catch-up", async () => {
		const modelRelease = Promise.withResolvers<void>()
		const { layer, closeAll } = makePiDurableTestLayer(async (model) => {
			await modelRelease.promise
			return makeAssistantReply(model, null, "Ready", 1, 1)
		})
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const session = yield* createIdleSession(apiFetch)
					const id = SessionId.make(session.id)
					const sessions = yield* SessionClient
					const runner = yield* SessionRunner
					yield* appendTestNotice(runner, id, "preview-catchup-notice", "Already committed")
					const catchup = yield* Deferred.make<void>()
					const release = yield* Deferred.make<void>()
					const subscribed = yield* Deferred.make<string>()
					const wrappedSessions: typeof sessions = {
						...sessions,
						forSession: (sessionId) => {
							const stub = sessions.forSession(sessionId)
							return {
								...stub,
								listEvents: (options) =>
									Deferred.succeed(catchup, undefined).pipe(
										Effect.andThen(Deferred.await(release)),
										Effect.andThen(stub.listEvents(options)),
									),
							}
						},
					}
					const { fetch: sseFetch } = yield* makeApiHandler.pipe(
						Effect.provideService(SessionClient, wrappedSessions),
						Effect.provideService(SessionPreviewSource, (lane) => {
							if (lane !== id) {
								Deferred.doneUnsafe(subscribed, Effect.succeed(lane))
							}
							return Stream.empty
						}),
					)
					const path = `/v1/sessions/${id}`
					const stream = yield* sendRequest(sseFetch, {
						method: "GET",
						path: path + "/events/stream?event_deltas%5B%5D=agent.message",
						headers: AUTH_HEADERS,
					})
					expect(stream.status).toBe(200)
					const read = yield* Effect.forkScoped(
						Effect.promise(() =>
							readSseUntil(stream, (event) => event.type === "session.status_idle"),
						),
					)
					yield* Deferred.await(catchup).pipe(Effect.timeout("5 seconds"))
					const selected = yield* sendRequest(apiFetch, {
						method: "POST",
						path: path + "/runtime",
						headers: AUTH_HEADERS,
						body: { model: "gpt-4o-mini" },
					})
					expect(selected.status).toBe(200)
					const sent = yield* sendRequest(apiFetch, {
						method: "POST",
						path: path + "/events",
						headers: AUTH_HEADERS,
						body: { events: [{ type: "user.message", content: messageContent("Begin") }] },
					})
					expect(sent.ok).toBe(true)
					yield* waitForSession(
						apiFetch,
						id,
						(head) => head.status === "running" && head.turn === 1,
					)
					yield* Deferred.succeed(release, undefined)
					expect(yield* Deferred.await(subscribed).pipe(Effect.timeout("5 seconds"))).toBe(
						conversationName(id, 1),
					)
					modelRelease.resolve()
					expect((yield* Fiber.join(read)).map(({ event }) => event)).toContain(
						"session.status_running",
					)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			modelRelease.resolve()
			await closeAll()
		}
	}, 30_000)

	it("enforces the encoded event batch limit without accepting a prefix", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const session = yield* createIdleSession(apiFetch)
					const path = `/v1/sessions/${session.id}/events`
					const post = (key: string, rawBody: string) =>
						sendRequest(apiFetch, {
							method: "POST",
							path,
							headers: { ...AUTH_HEADERS, "idempotency-key": key },
							rawBody,
						})
					const sessions = yield* SessionClient
					const recorded = () =>
						sessions
							.forSession(session.id)
							.listEvents({ limit: 100, order: "asc" })
							.pipe(
								Effect.map(({ data }) =>
									data.flatMap((row) => {
										if (row.type !== "user.message") {
											return []
										}
										const parsed = JSON.parse(row.payloadJson) as {
											content?: ReadonlyArray<{ text?: string }>
										}
										return (parsed.content ?? []).map(({ text }) => text ?? "")
									}),
								),
							)
					const fragmented = Array.from({ length: MAX_SESSION_EVENTS_PER_BATCH }, (_, index) => ({
						id: `budget-message-${index}`,
						type: "user.message",
						content: Array.from({ length: 4096 }, (_, block) => ({
							type: "text",
							text: block === 0 ? `${index} 漢😀"\\` : "x",
						})),
					}))
					const joined = fragmented.map(({ content }) => content.map(({ text }) => text).join("\n"))
					expect(joined.every((message) => message.length <= MAX_MESSAGE_TEXT_LENGTH)).toBe(true)
					const size = (value: string) => new TextEncoder().encode(value).byteLength
					const raw = JSON.stringify({ events: fragmented })
					expect(size(raw)).toBeGreaterThan(MAX_EVENTS_BODY_BYTES)
					const rejected = yield* post("fragmented", raw)
					expect(rejected.status).toBe(413)
					expect(yield* Effect.promise(() => rejected.json())).toMatchObject({
						error: { type: "payload_too_large", message: EVENTS_BODY_TOO_LARGE_MESSAGE },
					})
					expect(EVENTS_BODY_TOO_LARGE_MESSAGE).toContain(`at most ${MAX_EVENTS_BODY_BYTES} bytes`)
					expect(EVENTS_BODY_TOO_LARGE_MESSAGE).toContain('"source": {"type": "file", "file_id"')

					const compact = fragmented.map(({ id, type, content }) => ({
						id,
						type,
						content: [{ type: "text", text: content.map(({ text }) => text).join("\n") }],
					}))
					const first = JSON.stringify({ events: compact.slice(0, 4) })
					const exact = first.padEnd(first.length + MAX_EVENTS_BODY_BYTES - size(first), " ")
					expect(size(exact)).toBe(MAX_EVENTS_BODY_BYTES)
					expect(size(exact + " ")).toBe(MAX_EVENTS_BODY_BYTES + 1)
					expect((yield* post("first", exact + " ")).status).toBe(413)
					expect(yield* recorded()).toEqual([])

					const accepted = yield* post("first", exact)
					expect(accepted.status).toBe(200)
					const receipt: unknown = yield* Effect.promise(() => accepted.json())
					const retry = yield* post("first", first)
					expect(retry.status).toBe(200)
					expect(yield* Effect.promise(() => retry.json())).toEqual(receipt)
					const second = JSON.stringify({ events: compact.slice(4) })
					const conflict = yield* post("first", second)
					expect(conflict.status).toBe(409)
					expect(yield* Effect.promise(() => conflict.json())).toMatchObject({
						error: { code: "idempotency_key_reused" },
					})
					expect((yield* post("second", second)).status).toBe(200)
					const messages = yield* recorded().pipe(
						Effect.repeat({
							schedule: Schedule.spaced("5 millis"),
							times: 400,
							until: (events) => events.length >= joined.length,
						}),
					)
					expect(messages).toHaveLength(joined.length)
					expect(messages.map((text, index) => text === joined[index])).toEqual(
						joined.map(() => true),
					)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("records system guidance without starting a turn and uses it for later requests", async () => {
		const threadInstructions: Array<string> = []
		const { layer, closeAll } = makePiDurableTestLayer(async (model, context) => {
			threadInstructions.push(extractSystemText(context))
			return makeAssistantReply(model, null, "ok", 1, 1)
		})
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const session = yield* createIdleSession(apiFetch, "You are an assistant.")
					const path = `/v1/sessions/${session.id}/events`
					const send = (type: "system.message" | "user.message", ...texts: ReadonlyArray<string>) =>
						sendRequest(apiFetch, {
							method: "POST",
							path,
							headers: AUTH_HEADERS,
							body: { events: [{ type, content: texts.map((text) => ({ type: "text", text })) }] },
						})
					const system = yield* send("system.message", "Stay brief.", "Be precise.")
					expect(system.status).toBe(200)
					const receipt = (yield* Effect.promise(() => system.json())) as {
						data: ReadonlyArray<{ type: string; id: string; processed_at: string }>
					}
					expect(receipt.data[0]).toMatchObject({
						type: "system.message",
						content: [
							{ type: "text", text: "Stay brief." },
							{ type: "text", text: "Be precise." },
						],
						processed_at: expect.any(String),
					})
					expect(threadInstructions).toEqual([])
					const stream = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `${path}/stream`,
						headers: AUTH_HEADERS,
					})
					expect((yield* send("user.message", "First question")).status).toBe(200)
					yield* Effect.promise(() =>
						readSseUntil(stream, (event) => event.type === "session.status_idle"),
					)
					expect(threadInstructions[0]).toContain("You are an assistant.")
					expect(threadInstructions[0]).toContain("Stay brief.\nBe precise.")
					expect((yield* send("system.message", "Use metric units.")).status).toBe(200)
					const next = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `${path}/stream`,
						headers: AUTH_HEADERS,
					})
					expect((yield* send("user.message", "Second question")).status).toBe(200)
					const secondFrames = yield* Effect.promise(() =>
						readSseUntil(next, (event) => event.type === "session.status_idle" && event.turn === 2),
					)
					expect(threadInstructions[1]).toContain("Stay brief.\nBe precise.\n\nUse metric units.")
					const listed = yield* sendRequest(apiFetch, {
						method: "GET",
						path,
						headers: AUTH_HEADERS,
					})
					const history = (yield* Effect.promise(() => listed.json())) as {
						data: ReadonlyArray<{ type: string; id: string; seq: number; start_event_id?: string }>
					}
					const starts = history.data.filter(({ type }) => type === "span.model_request_start")
					const ends = history.data.filter(({ type }) => type === "span.model_request_end")
					expect(starts).toHaveLength(2)
					expect(ends.map(({ start_event_id }) => start_event_id)).toEqual(
						starts.map(({ id }) => id),
					)
					const resumed = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `${path}/stream`,
						headers: { ...AUTH_HEADERS, "last-event-id": String(starts[1]!.seq) },
					})
					const resumedFrames = yield* Effect.promise(() =>
						readSseUntil(
							resumed,
							(event) => event.type === "session.status_idle" && event.turn === 2,
						),
					)
					expect(resumedFrames.filter(({ event }) => event === "span.model_request_start")).toEqual(
						[],
					)
					expect(
						resumedFrames.find(({ event }) => event === "span.model_request_end")?.data,
					).toEqual(ends[1])
					expect(
						secondFrames
							.filter(({ event }) => event === "span.model_request_end")
							.map(({ data }) => data),
					).toEqual(ends)
					expect(history.data.find((event) => event.type === "system.message")).toMatchObject(
						receipt.data[0]!,
					)
					const competing = yield* Effect.all(
						[
							send("system.message", "a".repeat(60_000)),
							send("system.message", "b".repeat(60_000)),
						],
						{ concurrency: 2 },
					)
					expect(competing.map((response) => response.status).toSorted((a, b) => a - b)).toEqual([
						200, 400,
					])
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("reports the confirmed prefix of a batch without logging user message text when a later command fails unexpectedly", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 1, 1),
		)
		const loggedEntries: Array<unknown> = []
		const captureLogger = Logger.layer([
			Logger.make(({ message }) => {
				loggedEntries.push(message)
			}),
		])
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const real = yield* SessionRunner
					let failOnSend = Number.POSITIVE_INFINITY
					let sends = 0
					const flaky: typeof real = {
						...real,
						sendUserMessage: (input) =>
							Effect.suspend(() =>
								++sends === failOnSend
									? Effect.die(new Error("storage unavailable"))
									: real.sendUserMessage(input),
							),
					}
					const { fetch: apiFetch } = yield* makeApiHandler.pipe(
						Effect.provideService(SessionRunner, flaky),
					)
					const session = yield* createIdleSession(apiFetch)
					failOnSend = sends + 2
					const secretMessage = "TOP_SECRET_USER_TEXT_MUST_NOT_LOG"
					const res = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${session.id}/events`,
						headers: AUTH_HEADERS,
						body: {
							events: [secretMessage, "second"].map((text) => ({
								type: "user.message",
								content: [{ type: "text", text }],
							})),
						},
					})
					expect(res.status).toBe(500)
					const body = (yield* Effect.promise(() => res.json())) as {
						accepted: ReadonlyArray<{ content: ReadonlyArray<{ text: string }> }>
						failed_index?: number
						unconfirmed_index?: number
					}
					expect(body.accepted.map((event) => event.content[0]?.text)).toEqual([secretMessage])
					expect(body.failed_index).toBeUndefined()
					expect(body.unconfirmed_index).toBe(1)

					const serializedLogs = JSON.stringify(loggedEntries)
					expect(serializedLogs).not.toContain(secretMessage)
					expect(serializedLogs).toContain('"accepted_count":1')
					expect(serializedLogs).toContain('"unconfirmed_index":1')
				}).pipe(Effect.scoped, Effect.provide([layer, captureLogger])),
			)
		} finally {
			await closeAll()
		}
	})

	it("enters the workspace and gives it the hosts the environment allows before each turn, and ends a turn whose preparation was interrupted", async () => {
		let modelCalls = 0
		const { layer, closeAll, workspaceCalls, preparedWorkspaces, preparations } =
			makePiDurableTestLayer(async (model) => {
				modelCalls += 1
				return makeAssistantReply(model, null, "ok", 1, 1)
			})
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const session = yield* createIdleSession(apiFetch)
					preparations.push({ ok: true, environment_config: null, machine_credentials: [] })
					yield* sendAndSettle(apiFetch, session.id, ["Hello."], 1)
					expect(workspaceCalls).toEqual([`prepare ${session.id} 1`])
					expect(preparedWorkspaces).toEqual([
						{ sessionId: session.id, repositories: [], allowedHosts: null, setup: null },
					])
					expect(modelCalls).toBe(1)

					preparations.push({ ok: false, interrupted: true })
					yield* sendAndSettle(apiFetch, session.id, ["Stop."], 2)
					const listed = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${session.id}/events`,
						headers: AUTH_HEADERS,
					})
					const events = (yield* Effect.promise(() => listed.json())) as {
						data: ReadonlyArray<{ type: string; stop_reason?: unknown }>
					}
					expect(events.data.at(-1)?.stop_reason).toEqual({ type: "interrupted" })
					expect(events.data.some(({ type }) => type === "session.error")).toBe(false)
					expect(modelCalls).toBe(1)

					preparations.push({ ok: false, credentials_unavailable: true })
					yield* sendAndSettle(apiFetch, session.id, ["Try again."], 3)
					const unavailable = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${session.id}/events`,
						headers: AUTH_HEADERS,
					})
					const result = (yield* Effect.promise(() => unavailable.json())) as {
						data: ReadonlyArray<{ type: string; error?: unknown }>
					}
					expect(result.data.filter(({ type }) => type === "session.error")).toMatchObject([
						{ error: { type: "machine_credentials_unavailable" } },
					])
					expect(modelCalls).toBe(1)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("ends an interrupted turn only when the harness stops, and stops the harness and discards the workspace when a session is archived", async () => {
		let aborted = 0
		const starts: Array<() => void> = []
		const started = [0, 1].map(
			() =>
				new Promise<void>((resolve) => {
					starts.push(resolve)
				}),
		)
		let calls = 0
		const { layer, closeAll, discardedWorkspaces, workspaceCalls } = makePiDurableTestLayer(
			async (model, _context, signal) => {
				starts[calls++]?.()
				await new Promise<void>((resolve) => {
					signal?.addEventListener(
						"abort",
						() => {
							aborted += 1
							resolve()
						},
						{ once: true },
					)
				})
				return { ...makeAssistantReply(model, null, "", 0, 0), stopReason: "aborted" as const }
			},
			{ interruptTimeout: Effect.runSync(HarnessLimits).interruptTimeout },
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const post = (id: string, path: string, body?: unknown) =>
						sendRequest(apiFetch, {
							method: "POST",
							path: `/v1/sessions/${id}${path}`,
							headers: AUTH_HEADERS,
							...(body === undefined ? {} : { body }),
						})
					const message = {
						events: [{ type: "user.message", content: [{ type: "text", text: "work" }] }],
					}
					const statusOf = (id: string) =>
						Effect.gen(function* () {
							const res = yield* sendRequest(apiFetch, {
								method: "GET",
								path: `/v1/sessions/${id}`,
								headers: AUTH_HEADERS,
							})
							return ((yield* Effect.promise(() => res.json())) as { status: string }).status
						})

					const interrupted = yield* createIdleSession(apiFetch)
					yield* post(interrupted.id, "/events", message)
					yield* Effect.promise(() => started[0]!)
					expect(
						(yield* post(interrupted.id, "/events", { events: [{ type: "user.interrupt" }] }))
							.status,
					).toBe(200)
					for (
						let attempt = 0;
						attempt < 400 && (yield* statusOf(interrupted.id)) !== "idle";
						attempt++
					) {
						yield* Effect.sleep("5 millis")
					}
					const listed = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${interrupted.id}/events`,
						headers: AUTH_HEADERS,
					})
					const events = (
						(yield* Effect.promise(() => listed.json())) as {
							data: ReadonlyArray<{
								seq: number
								type: string
								stop_reason?: { type: string }
								interrupted?: boolean
							}>
						}
					).data
					expect(events.map((event) => event.type)).toEqual([
						"user.message",
						"session.status_running",
						"span.model_request_start",
						"user.interrupt",
						"span.model_request_end",
						"session.status_idle",
					])
					expect(events.at(-1)).toMatchObject({
						stop_reason: { type: "end_turn" },
						interrupted: true,
					})
					const stream = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${interrupted.id}/events/stream?after=${(events.at(-1)?.seq ?? 1) - 1}`,
						headers: AUTH_HEADERS,
					})
					const reader = stream.body?.getReader()
					const first = yield* Effect.promise(async () => {
						const decoder = new TextDecoder()
						let text = ""
						while (reader !== undefined && !text.includes("session.status_idle")) {
							const part = await reader.read()
							if (part.done) {
								break
							}
							text += decoder.decode(part.value, { stream: true })
						}
						await reader?.cancel()
						return text
					})
					expect(first).toContain('"interrupted":true')
					expect(aborted).toBe(1)
					expect(workspaceCalls).toContain(`interrupt ${interrupted.id} 1`)
					expect(
						(yield* post(interrupted.id, "/events", { events: [{ type: "user.interrupt" }] }))
							.status,
					).toBe(200)
					expect(yield* statusOf(interrupted.id)).toBe("idle")

					const archived = yield* createIdleSession(apiFetch)
					yield* post(archived.id, "/events", message)
					yield* Effect.promise(() => started[1]!)
					expect((yield* post(archived.id, "/archive")).status).toBe(200)
					for (
						let attempt = 0;
						attempt < 400 && (aborted < 2 || discardedWorkspaces.length === 0);
						attempt++
					) {
						yield* Effect.sleep("5 millis")
					}
					expect(aborted).toBe(2)
					expect(discardedWorkspaces).toEqual([archived.id])
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it.each([
		{ at: "during a model call that stops", stops: true, tool: false },
		{ at: "during a model call that does not stop", stops: false, tool: false },
		{ at: "while the turn waits for a tool result", stops: true, tool: true },
	])(
		"sends an open stream, and one that resumes, the end of a turn interrupted $at",
		async ({ stops, tool }) => {
			const release = Promise.withResolvers<void>()
			const { layer, closeAll } = makePiDurableTestLayer(
				async (model, _context, signal) => {
					if (tool) {
						return {
							...makeAssistantReply(model, null, "", 1, 1),
							content: [{ type: "toolCall" as const, id: "call_1", name: "lookup", arguments: {} }],
							stopReason: "toolUse" as const,
						}
					}
					if (stops) {
						signal?.addEventListener("abort", () => release.resolve(), { once: true })
					}
					await release.promise
					return { ...makeAssistantReply(model, null, "", 0, 0), stopReason: "aborted" as const }
				},
				{ mcpTools: [] },
			)
			try {
				await Effect.runPromise(
					Effect.gen(function* () {
						const { fetch: apiFetch } = yield* makeApiHandler
						const session = yield* createIdleSession(apiFetch, undefined, {
							tools: [
								{
									type: "custom",
									name: "lookup",
									description: "Looks an order up",
									input_schema: { type: "object", properties: {} },
								},
							],
						})
						const send = (event: unknown) =>
							sendRequest(apiFetch, {
								method: "POST",
								path: `/v1/sessions/${session.id}/events`,
								headers: AUTH_HEADERS,
								body: { events: [event] },
							})
						const readUntil = (after: number, last: (event: SseEventData) => boolean) =>
							Effect.gen(function* () {
								const response = yield* sendRequest(apiFetch, {
									method: "GET",
									path: `/v1/sessions/${session.id}/events/stream?after=${after}`,
									headers: AUTH_HEADERS,
								})
								return yield* Effect.promise(() => readSseUntil(response, last)).pipe(
									Effect.timeout("5 seconds"),
								)
							})
						const ended = (event: SseEventData) =>
							event.type === "session.status_idle" && event["interrupted"] === true

						const open = yield* Effect.forkScoped(readUntil(0, ended))
						yield* send({ type: "user.message", content: [{ type: "text", text: "work" }] })
						yield* readUntil(0, ({ type }) =>
							tool ? type === "session.status_idle" : type === "span.model_request_start",
						)
						expect((yield* send({ type: "user.interrupt" })).status).toBe(200)

						const frames = yield* Fiber.join(open)
						expect(frames.at(-1)?.data).toMatchObject({ stop_reason: { type: "end_turn" } })
						const resumed = yield* readUntil(Number(frames.at(-2)?.id), ended)
						expect(resumed).toEqual(frames.slice(-1))
					}).pipe(
						Effect.ensuring(Effect.sync(() => release.resolve())),
						Effect.scoped,
						Effect.provide(layer),
					),
				)
			} finally {
				await closeAll()
			}
		},
	)

	it("answers an archive while the workspace discard is still waiting, and discards it once that can finish", async () => {
		const { layer, closeAll, discardedWorkspaces, setBeforeDiscard } = makePiDurableTestLayer(
			async (model) => makeAssistantReply(model, null, "ok", 1, 1),
		)
		let release: () => void = () => undefined
		setBeforeDiscard(
			() =>
				new Promise<void>((resolve) => {
					release = resolve
				}),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const session = yield* createIdleSession(apiFetch)
					const archived = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${session.id}/archive`,
						headers: AUTH_HEADERS,
					}).pipe(Effect.timeoutOption("10 seconds"))
					expect(Option.map(archived, (response) => response.status)).toEqual(Option.some(200))
					expect(discardedWorkspaces).toEqual([])
					release()
					for (let attempt = 0; attempt < 400 && discardedWorkspaces.length === 0; attempt++) {
						yield* Effect.sleep("5 millis")
					}
					expect(discardedWorkspaces).toEqual([session.id])
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			release()
			await closeAll()
		}
	}, 30_000)

	it("validates oversized joined user.message text, reports partial event-batch failures, and prefers Last-Event-ID over ?after=", async () => {
		let releaseTurn: (() => void) | undefined
		const turnBlocked = new Promise<void>((resolve) => {
			releaseTurn = resolve
		})

		const { layer, closeAll } = makePiDurableTestLayer(async (model, context, signal) => {
			const text = extractLastUserText(context)
			if (text === "slow-turn") {
				await new Promise<void>((resolve) => {
					if (signal?.aborted) {
						resolve()
						return
					}
					const onAbort = () => resolve()
					signal?.addEventListener("abort", onAbort, { once: true })
					void turnBlocked.then(() => {
						signal?.removeEventListener("abort", onAbort)
						resolve()
					})
				})
				if (signal?.aborted) {
					return {
						...makeAssistantReply(model, null, "", 0, 0),
						stopReason: "aborted",
						errorMessage: "Aborted",
					}
				}
			}
			return makeAssistantReply(model, null, `Reply: ${text}`, 5, 3)
		})

		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler

					const agentRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/agents",
						headers: AUTH_HEADERS,
						body: { name: "Test Agent", model: "gpt-4o-mini" },
					})
					const agent = (yield* Effect.promise(() => agentRes.json())) as { id: string }

					const envRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/environments",
						headers: AUTH_HEADERS,
						body: { name: "Test Env" },
					})
					const env = (yield* Effect.promise(() => envRes.json())) as { id: string }

					const sessRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/sessions",
						headers: AUTH_HEADERS,
						body: { agent: agent.id, environment_id: env.id },
					})
					const session = (yield* Effect.promise(() => sessRes.json())) as { id: string }

					const oversizedRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${session.id}/events`,
						headers: AUTH_HEADERS,
						body: {
							events: [
								{
									type: "user.message",
									content: [
										{ type: "text", text: "a".repeat(9000) },
										{ type: "text", text: "b".repeat(9000) },
									],
								},
							],
						},
					})
					expect(oversizedRes.status).toBe(400)

					const runningStream = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${session.id}/events/stream`,
						headers: AUTH_HEADERS,
					})
					const slowSendRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${session.id}/events`,
						headers: AUTH_HEADERS,
						body: {
							events: [
								{
									type: "user.message",
									content: [{ type: "text", text: "slow-turn" }],
								},
							],
						},
					})
					expect(slowSendRes.status).toBe(200)
					yield* Effect.promise(() =>
						readSseUntil(runningStream, (evt) => evt.type === "session.status_running"),
					)

					const message = (text: string) => ({
						type: "user.message",
						content: [{ type: "text", text }],
					})
					// The queue holds MAX_PENDING_USER_MESSAGES; one batch sends at most MAX_SESSION_EVENTS_PER_BATCH.
					for (let sent = 0; sent < MAX_PENDING_USER_MESSAGES - 1;) {
						const count = Math.min(
							MAX_SESSION_EVENTS_PER_BATCH,
							MAX_PENDING_USER_MESSAGES - 1 - sent,
						)
						const queuedRes = yield* sendRequest(apiFetch, {
							method: "POST",
							path: `/v1/sessions/${session.id}/events`,
							headers: AUTH_HEADERS,
							body: {
								events: Array.from({ length: count }, (_, n) => message(`queued-${sent + n}`)),
							},
						})
						expect(queuedRes.status).toBe(200)
						sent += count
					}
					const overflowRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${session.id}/events`,
						headers: AUTH_HEADERS,
						body: { events: [message("eighth"), message("ninth")] },
					})
					expect(overflowRes.status).toBe(429)
					const overflowBody = (yield* Effect.promise(() => overflowRes.json())) as {
						accepted: ReadonlyArray<{ type: string; content: ReadonlyArray<{ text: string }> }>
						failed_index?: number
						unconfirmed_index?: number
					}
					expect(overflowBody.accepted.map((event) => event.content[0]?.text)).toEqual(["eighth"])
					expect(overflowBody.failed_index).toBe(1)
					expect(overflowBody.unconfirmed_index).toBeUndefined()

					releaseTurn?.()
					const waitIdleStream = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${session.id}/events/stream`,
						headers: AUTH_HEADERS,
					})
					const allSoFar = yield* Effect.promise(() =>
						readSseUntil(waitIdleStream, (evt) => evt.type === "session.status_idle"),
					)
					expect(allSoFar.length).toBeGreaterThanOrEqual(4)

					const thirdId = allSoFar[2]!.id
					const resumedStream = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${session.id}/events/stream?after=1`,
						headers: { ...AUTH_HEADERS, "last-event-id": thirdId },
					})
					const resumedFrames = yield* Effect.promise(() =>
						readSseUntil(resumedStream, (evt) => evt.type === "session.status_idle"),
					)
					expect(resumedFrames.map((f) => f.id)).toEqual(allSoFar.slice(3).map((f) => f.id))

					const overriddenInvalidQueryStream = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${session.id}/events/stream?after=invalid`,
						headers: { ...AUTH_HEADERS, "last-event-id": thirdId },
					})
					expect(overriddenInvalidQueryStream.status).toBe(200)
					const overriddenFrames = yield* Effect.promise(() =>
						readSseUntil(overriddenInvalidQueryStream, (evt) => evt.type === "session.status_idle"),
					)
					expect(overriddenFrames.map((f) => f.id)).toEqual(allSoFar.slice(3).map((f) => f.id))

					const invalidQueryStream = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${session.id}/events/stream?after=invalid`,
						headers: AUTH_HEADERS,
					})
					expect(invalidQueryStream.status).toBe(400)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			releaseTurn?.()
			await closeAll()
		}
	})

	it("does not repeat a failed turn's prompt on the next turn and rejects version-mismatched partial updates", async () => {
		const seenInputs: Array<string> = []
		let turnCount = 0

		const { layer, closeAll } = makePiDurableTestLayer(async (model, context) => {
			turnCount++
			const text = extractLastUserText(context)
			seenInputs.push(text)
			if (turnCount === 1) {
				return {
					...makeAssistantReply(model, null, "", 0, 0),
					stopReason: "error",
					errorMessage: "temporary upstream failure",
				}
			}
			return makeAssistantReply(model, null, `Answered: ${text}`, 10, 5)
		})

		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler

					const agentRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/agents",
						headers: AUTH_HEADERS,
						body: { name: "Agent One", model: "gpt-4o-mini", system: "System 1" },
					})
					const agent = (yield* Effect.promise(() => agentRes.json())) as { id: string }

					const mismatchAgentRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/agents/${agent.id}`,
						headers: AUTH_HEADERS,
						body: { version: 2, name: "Should Reject" },
					})
					expect(mismatchAgentRes.status).toBe(409)

					const envRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/environments",
						headers: AUTH_HEADERS,
						body: { name: "Env One" },
					})
					const env = (yield* Effect.promise(() => envRes.json())) as { id: string }

					const mismatchEnvRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/environments/${env.id}`,
						headers: AUTH_HEADERS,
						body: { version: 2, name: "Should Reject" },
					})
					expect(mismatchEnvRes.status).toBe(409)

					const sessRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/sessions",
						headers: AUTH_HEADERS,
						body: { agent: agent.id, environment_id: env.id },
					})
					const session = (yield* Effect.promise(() => sessRes.json())) as { id: string }

					const stream1 = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${session.id}/events/stream`,
						headers: AUTH_HEADERS,
					})
					yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${session.id}/events`,
						headers: AUTH_HEADERS,
						body: {
							events: [{ type: "user.message", content: [{ type: "text", text: "First prompt" }] }],
						},
					})
					const turn1Frames = yield* Effect.promise(() =>
						readSseUntil(stream1, (evt) => evt.type === "session.status_idle"),
					)
					const afterTurn1 = turn1Frames.at(-1)!.id

					const stream2 = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${session.id}/events/stream?after=${afterTurn1}`,
						headers: AUTH_HEADERS,
					})
					yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${session.id}/events`,
						headers: AUTH_HEADERS,
						body: {
							events: [
								{ type: "user.message", content: [{ type: "text", text: "Second prompt" }] },
							],
						},
					})
					const turn2Frames = yield* Effect.promise(() =>
						readSseUntil(stream2, (evt) => evt.type === "session.status_idle"),
					)
					expect(turn2Frames.find((f) => f.event === "agent.message")?.data.content).toEqual([
						{ type: "text", text: "Answered: Second prompt" },
					])
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}

		expect(seenInputs).toEqual(["First prompt", "Second prompt"])
	})

	it("preserves a successor turn when user interrupts a blocked generation and immediately sends a new message", async () => {
		let turn1StartedResolve: (() => void) | undefined
		const turn1Started = new Promise<void>((resolve) => {
			turn1StartedResolve = resolve
		})
		let turn1Aborted = false

		const { layer, closeAll } = makePiDurableTestLayer(async (model, context, signal) => {
			const text = extractLastUserText(context)
			if (text === "blocked-turn-1") {
				turn1StartedResolve?.()
				await new Promise<void>((resolve) => {
					if (signal?.aborted) {
						turn1Aborted = true
						resolve()
						return
					}
					signal?.addEventListener(
						"abort",
						() => {
							turn1Aborted = true
							resolve()
						},
						{ once: true },
					)
				})
				return {
					...makeAssistantReply(model, null, "", 0, 0),
					stopReason: "aborted",
					errorMessage: "Aborted by successor turn",
				}
			}
			return makeAssistantReply(model, null, `Successor: ${text}`, 8, 4)
		})

		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler

					const agentRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/agents",
						headers: AUTH_HEADERS,
						body: { name: "Race Agent", model: "gpt-4o-mini" },
					})
					const agent = (yield* Effect.promise(() => agentRes.json())) as { id: string }

					const envRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/environments",
						headers: AUTH_HEADERS,
						body: { name: "Race Env" },
					})
					const env = (yield* Effect.promise(() => envRes.json())) as { id: string }

					const sessRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/sessions",
						headers: AUTH_HEADERS,
						body: { agent: agent.id, environment_id: env.id },
					})
					const session = (yield* Effect.promise(() => sessRes.json())) as { id: string }

					const streamRes = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${session.id}/events/stream`,
						headers: AUTH_HEADERS,
					})

					yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${session.id}/events`,
						headers: AUTH_HEADERS,
						body: {
							events: [
								{ type: "user.message", content: [{ type: "text", text: "blocked-turn-1" }] },
							],
						},
					})
					yield* Effect.promise(() => turn1Started)

					const interruptRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${session.id}/events`,
						headers: AUTH_HEADERS,
						body: { events: [{ type: "user.interrupt" }] },
					})
					expect(interruptRes.status).toBe(200)

					const turn2Res = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${session.id}/events`,
						headers: AUTH_HEADERS,
						body: {
							events: [{ type: "user.message", content: [{ type: "text", text: "fresh-turn-2" }] }],
						},
					})
					expect(turn2Res.status).toBe(200)

					const frames = yield* Effect.promise(() =>
						readSseUntil(streamRes, (evt) => evt.type === "agent.message"),
					)
					expect(frames.find((f) => f.event === "agent.message")?.data.content).toEqual([
						{ type: "text", text: "Successor: fresh-turn-2" },
					])
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}

		expect(turn1Aborted).toBe(true)
	})

	it("pages SSE catch-up and percent-decodes route IDs", async () => {
		const listCalls: Array<{ afterSeq?: number; limit?: number; returned?: number }> = []
		const busOpens: Array<string> = []

		const { layer: baseLayer, closeAll } = makePiDurableTestLayer(async (model, context) =>
			makeAssistantReply(model, null, `Reply ${extractLastUserText(context)}`, 4, 2),
		)
		const spyLayer = Layer.mergeAll(
			Layer.effect(
				SessionClient,
				Effect.map(SessionClient, (original) => ({
					...original,
					forSession: (sessionId) => {
						const stub = original.forSession(sessionId)
						return {
							...stub,
							listEvents: (opts) => {
								const call: (typeof listCalls)[number] = {
									...(opts?.afterSeq === undefined ? {} : { afterSeq: opts.afterSeq }),
									...(opts?.limit === undefined ? {} : { limit: opts.limit }),
								}
								listCalls.push(call)
								return stub
									.listEvents(opts)
									.pipe(Effect.tap((page) => Effect.sync(() => (call.returned = page.data.length))))
							},
						}
					},
				})),
			),
			Layer.effect(
				SessionEventBus,
				Effect.map(SessionEventBus, (original) => ({
					...original,
					open: (sessionId) =>
						Effect.sync(() => busOpens.push(sessionId)).pipe(
							Effect.andThen(original.open(sessionId)),
						),
				})),
			),
		)
		const spiedLayer = spyLayer.pipe(Layer.provideMerge(baseLayer))

		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const tenants = yield* TenantClient
					const tenant = tenants.forTenant(DEFAULT_WORKSPACE_ID)
					const runner = yield* SessionRunner

					for (const [id, versionId, name] of [
						["team A", "teamA_v1", "Space Team"],
						["team%20A", "teamPct20A_v1", "Literal Percent Team"],
					] as const) {
						yield* tenant.createAgentV2({
							id: AgentId.make(id),
							workspace_id: DEFAULT_WORKSPACE_ID,
							version_id: AgentVersionId.make(versionId),
							name,
							harness: "pi",
							replies_only: false,
							model_id: "gpt-4o-mini",
							provider_credential_id: "",
							model_effort: "",
							has_system: false,
							system: "",
							has_description: false,
							description: "",
							mcp_servers: NO_MCP_SERVERS,
							tools: NO_AGENT_TOOLS,
							skills: "[]",
							skill_history: "[]",
							subagents: NO_AGENT_SUBAGENTS,
							metadata_json: "{}",
						})
						yield* tenants.directory.registerAgentDirectory(id, DEFAULT_WORKSPACE_ID)
					}

					const getSpaceRes = yield* sendRequest(apiFetch, {
						method: "GET",
						path: "/v1/agents/team%20A",
						headers: AUTH_HEADERS,
					})
					expect(getSpaceRes.status).toBe(200)
					const spaceAgent = (yield* Effect.promise(() => getSpaceRes.json())) as {
						id: string
						name: string
					}
					expect(spaceAgent).toMatchObject({ id: "team A", name: "Space Team" })

					const getLiteralRes = yield* sendRequest(apiFetch, {
						method: "GET",
						path: "/v1/agents/team%2520A",
						headers: AUTH_HEADERS,
					})
					expect(getLiteralRes.status).toBe(200)
					const literalAgent = (yield* Effect.promise(() => getLiteralRes.json())) as {
						id: string
						name: string
					}
					expect(literalAgent).toMatchObject({ id: "team%20A", name: "Literal Percent Team" })

					const updateSpaceRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/agents/team%20A",
						headers: AUTH_HEADERS,
						body: { version: 1, name: "Space Team Updated" },
					})
					expect(updateSpaceRes.status).toBe(200)

					const verifyLiteralRes = yield* sendRequest(apiFetch, {
						method: "GET",
						path: "/v1/agents/team%2520A",
						headers: AUTH_HEADERS,
					})
					const verifyLiteral = (yield* Effect.promise(() => verifyLiteralRes.json())) as {
						name: string
						version: number
					}
					expect(verifyLiteral).toMatchObject({ name: "Literal Percent Team", version: 1 })

					const malformedRes = yield* sendRequest(apiFetch, {
						method: "GET",
						path: "/v1/agents/%E0%A4%A",
						headers: AUTH_HEADERS,
					})
					expect(malformedRes.status).toBe(404)

					const envRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/environments",
						headers: AUTH_HEADERS,
						body: { name: "SSE Paging Env" },
					})
					const env = (yield* Effect.promise(() => envRes.json())) as { id: string }

					const sessRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/sessions",
						headers: AUTH_HEADERS,
						body: { agent: "team A", environment_id: env.id },
					})
					const sess = (yield* Effect.promise(() => sessRes.json())) as { id: string }
					const sessionId = SessionId.make(sess.id)

					const extraErrors = SSE_CATCHUP_PAGE_SIZE + 15
					for (let i = 1; i <= extraErrors; i++) {
						yield* appendTestNotice(runner, sessionId, `test-notice-${i}`, `Event ${i}`)
					}

					listCalls.length = 0
					busOpens.length = 0
					const streamRes = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${sess.id}/events/stream`,
						headers: AUTH_HEADERS,
					})

					const readerPromise = readSseUntil(
						streamRes,
						(evt) =>
							evt.type === "session.error" &&
							(evt.error as { message?: string } | undefined)?.message === "Live after catchup",
					)

					yield* Effect.sleep("5 millis").pipe(
						Effect.repeat({ until: () => busOpens.length > 0 && listCalls.length >= 2 }),
						Effect.timeout("5 seconds"),
					)
					yield* appendTestNotice(runner, sessionId, "test-notice-live", "Live after catchup")

					const allFrames = yield* Effect.promise(() => readerPromise)

					const expectedTotal = extraErrors + 1
					expect(allFrames.length).toBe(expectedTotal)
					for (let i = 0; i < allFrames.length; i++) {
						expect(allFrames[i]?.id).toBe(String(i + 1))
					}

					expect(listCalls.length).toBeGreaterThanOrEqual(2)
					for (const call of listCalls) {
						expect(call.limit).toBeLessThanOrEqual(SSE_CATCHUP_PAGE_SIZE)
					}
					expect(busOpens).toEqual([sessionId])
				}).pipe(Effect.scoped, Effect.provide(spiedLayer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("opens an idle stream at once with a keepalive comment and ends it once the session is archived", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "unused", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const session = yield* createIdleSession(apiFetch)

					const idle = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${session.id}/events/stream`,
						headers: AUTH_HEADERS,
					})
					const reader = idle.body?.getReader()
					if (reader === undefined) {
						throw new Error("Expected SSE response body stream")
					}
					const first = yield* Effect.promise(() => reader.read())
					expect(new TextDecoder().decode(first.value)).toBe(": keepalive\n\n")
					yield* Effect.promise(() => reader.cancel())

					yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${session.id}/archive`,
						headers: AUTH_HEADERS,
					})
					const archived = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${session.id}/events/stream`,
						headers: AUTH_HEADERS,
					})
					const text = yield* Effect.promise(() => archived.text())
					const eventNames = text
						.split("\n")
						.filter((line) => line.startsWith("event: "))
						.map((line) => line.slice(7))
					expect(eventNames.at(-1)).toBe("session.archived")

					const lastId = text
						.split("\n")
						.filter((line) => line.startsWith("id: "))
						.at(-1)
						?.slice(4)
					const caughtUp = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${session.id}/events/stream`,
						headers: { ...AUTH_HEADERS, "last-event-id": lastId ?? "" },
					})
					expect(caughtUp.status).toBe(204)

					const futureSession = yield* createIdleSession(apiFetch)
					const futureStream = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${futureSession.id}/events/stream?after=9999`,
						headers: AUTH_HEADERS,
					})
					expect(futureStream.status).toBe(200)
					const futureStreamDone = futureStream.text()
					yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${futureSession.id}/archive`,
						headers: AUTH_HEADERS,
					})
					const futureBody = yield* Effect.promise(() => futureStreamDone)
					expect(futureBody).not.toContain("event: session.archived")
				}).pipe(
					Effect.scoped,
					Effect.provide(
						Layer.succeed(SseKeepaliveInterval, "1 hour").pipe(Layer.provideMerge(layer)),
					),
				),
			)
		} finally {
			await closeAll()
		}
	})

	it("ends an idle event stream at the connection cap so clients reconnect", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "unused", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const session = yield* createIdleSession(apiFetch)
					yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${session.id}/events`,
						headers: AUTH_HEADERS,
						body: {
							events: [{ type: "user.message", content: [{ type: "text", text: "hi" }] }],
						},
					})
					const stream = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${session.id}/events/stream`,
						headers: AUTH_HEADERS,
					})
					expect(stream.status).toBe(200)
					const text = yield* Effect.promise(() => stream.text())
					expect(text).toContain("event: user.message")
					expect(text).not.toContain("event: session.archived")
				}).pipe(
					Effect.scoped,
					Effect.provide(
						Layer.succeed(SseMaxConnectionDuration, "400 millis").pipe(Layer.provideMerge(layer)),
					),
				),
			)
		} finally {
			await closeAll()
		}
	})

	it("ends an event stream opened with an API key soon after the key is archived", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "unused", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const session = yield* createIdleSession(apiFetch)
					const created = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/api_keys",
						headers: AUTH_HEADERS,
						body: { name: "leaked" },
					})
					const key = (yield* Effect.promise(() => created.json())) as {
						readonly id: string
						readonly secret: string
					}
					const stream = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${session.id}/events/stream`,
						headers: { authorization: `Bearer ${key.secret}` },
					})
					expect(stream.status).toBe(200)
					const done = stream.text()
					const archived = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/api_keys/${key.id}/archive`,
						headers: AUTH_HEADERS,
					})
					expect(archived.status).toBe(200)
					const ended = yield* Effect.promise(() =>
						Promise.race([
							done.then(() => "ended" as const),
							new Promise<"open">((resolve) => {
								setTimeout(() => resolve("open"), 1500)
							}),
						]),
					)
					expect(ended).toBe("ended")
				}).pipe(
					Effect.scoped,
					Effect.provide(
						Layer.succeed(SseKeepaliveInterval, "50 millis").pipe(Layer.provideMerge(layer)),
					),
				),
			)
		} finally {
			await closeAll()
		}
	})

	it("ends an event stream opened with an API key soon after the key expires", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "unused", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const session = yield* createIdleSession(apiFetch)
					const expiresAt = DateTime.add(yield* DateTime.now, { seconds: 1 })
					const created = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/api_keys",
						headers: AUTH_HEADERS,
						body: { name: "short-lived", expires_at: DateTime.formatIso(expiresAt) },
					})
					const key = (yield* Effect.promise(() => created.json())) as {
						readonly id: string
						readonly secret: string
					}
					const stream = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${session.id}/events/stream`,
						headers: { authorization: `Bearer ${key.secret}` },
					})
					expect(stream.status).toBe(200)
					const done = stream.text()
					const ended = yield* Effect.promise(() =>
						Promise.race([
							done.then(() => "ended" as const),
							new Promise<"open">((resolve) => {
								setTimeout(() => resolve("open"), 2500)
							}),
						]),
					)
					expect(ended).toBe("ended")
				}).pipe(
					Effect.scoped,
					Effect.provide(
						Layer.succeed(SseKeepaliveInterval, "50 millis").pipe(Layer.provideMerge(layer)),
					),
				),
			)
		} finally {
			await closeAll()
		}
	})

	it("returns 404 for missing sessions and preserves keyed session creation and version pinning", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					for (const path of [
						"/v1/sessions/sess_does_not_exist_404",
						"/v1/sessions/sess_does_not_exist_404/events",
						"/v1/sessions/sess_does_not_exist_404/events/stream",
					]) {
						const missingRes = yield* sendRequest(apiFetch, {
							method: "GET",
							path,
							headers: AUTH_HEADERS,
						})
						expect(missingRes.status).toBe(404)
					}

					const created = <A>(path: string, body: Readonly<Record<string, string>>) =>
						Effect.flatMap(
							sendRequest(apiFetch, { method: "POST", path, headers: AUTH_HEADERS, body }),
							(res) => Effect.promise(() => res.json() as Promise<A>),
						)
					const agent = yield* created<{ id: string }>("/v1/agents", {
						name: "Keyed",
						model: "gpt-4o-mini",
					})
					const environment = yield* created<{ id: string }>("/v1/environments", { name: "Keyed" })
					const keyedCreate = (key: string, messages: ReadonlyArray<string>, title = "Keyed") =>
						sendRequest(apiFetch, {
							method: "POST",
							path: "/v1/sessions",
							headers: { ...AUTH_HEADERS, "idempotency-key": key },
							body: {
								agent: agent.id,
								environment_id: environment.id,
								title,
								initial_events: messages.map((text) => ({
									type: "user.message",
									content: [{ type: "text", text }],
								})),
							},
						})

					for (const [index, messages] of [[], ["one"], ["first", "second"]].entries()) {
						const key = `keyed-retry-${index}`
						const first = yield* keyedCreate(key, messages)
						expect(first.status).toBe(201)
						const body = (yield* Effect.promise(() => first.json())) as {
							id: string
							status: string
							turn: number
							title: string
						}
						expect(body).toMatchObject({
							id: expect.stringMatching(/^sess_/),
							title: "Keyed",
							status: messages.length === 0 ? "idle" : "running",
							turn: messages.length === 0 ? 0 : 1,
						})
						expect((yield* keyedCreate(key, messages, "Different title")).status).toBe(409)
						expect((yield* keyedCreate(key, [...messages, "extra"])).status).toBe(409)
						const retried = yield* keyedCreate(key, messages)
						expect(retried.status).toBe(201)
						expect(yield* Effect.promise(() => retried.json())).toEqual(body)

						const listed = yield* sendRequest(apiFetch, {
							method: "GET",
							path: `/v1/sessions/${body.id}/events`,
							headers: AUTH_HEADERS,
						})
						expect(listed.status).toBe(200)
						const events = (yield* Effect.promise(() => listed.json())) as {
							data: ReadonlyArray<{ type: string; content?: ReadonlyArray<{ text: string }> }>
						}
						expect(
							events.data
								.filter(({ type }) => type === "user.message")
								.map(({ content }) => content?.[0]?.text),
						).toEqual(messages)
					}

					// Rejects session creation after environment deletion or agent archival
					const env2 = yield* created<{ id: string }>("/v1/environments", { name: "Ephemeral" })
					expect(
						(yield* sendRequest(apiFetch, {
							method: "DELETE",
							path: `/v1/environments/${env2.id}`,
							headers: AUTH_HEADERS,
						})).status,
					).toBe(200)
					expect(
						(yield* sendRequest(apiFetch, {
							method: "POST",
							path: "/v1/sessions",
							headers: AUTH_HEADERS,
							body: { agent: agent.id, environment_id: env2.id },
						})).status,
					).toBe(404)

					// Pins agent version on session creation across subsequent updates
					expect(
						(yield* sendRequest(apiFetch, {
							method: "POST",
							path: `/v1/agents/${agent.id}`,
							headers: AUTH_HEADERS,
							body: { version: 1, name: "Keyed v2", system: "Updated system" },
						})).status,
					).toBe(200)
					const v2SessRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/sessions",
						headers: AUTH_HEADERS,
						body: { agent: agent.id, environment_id: environment.id },
					})
					expect(v2SessRes.status).toBe(201)
					const v2Sess = (yield* Effect.promise(() => v2SessRes.json())) as {
						id: string
						agent: { id: string; version: number }
					}
					expect(v2Sess.agent).toMatchObject({ id: agent.id, version: 2 })

					expect(
						(yield* sendRequest(apiFetch, {
							method: "POST",
							path: `/v1/agents/${agent.id}`,
							headers: AUTH_HEADERS,
							body: { version: 2, name: "Keyed v3" },
						})).status,
					).toBe(200)
					const stillV2 = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${v2Sess.id}`,
						headers: AUTH_HEADERS,
					})
					expect(stillV2.status).toBe(200)
					expect(yield* Effect.promise(() => stillV2.json())).toMatchObject({
						id: v2Sess.id,
						agent: { id: agent.id, version: 2 },
					})

					expect(
						(yield* sendRequest(apiFetch, {
							method: "POST",
							path: `/v1/agents/${agent.id}/archive`,
							headers: AUTH_HEADERS,
						})).status,
					).toBe(200)
					expect(
						(yield* sendRequest(apiFetch, {
							method: "POST",
							path: "/v1/sessions",
							headers: AUTH_HEADERS,
							body: { agent: agent.id, environment_id: environment.id },
						})).status,
					).toBe(409)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("preserves live message blocks in history and replays only the same ordered content", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model, context) =>
			makeAssistantReply(model, null, `ok:${extractLastUserText(context)}`, 4, 2),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const session = yield* createIdleSession(apiFetch)
					const send = (key: string, id: string, blocks: ReadonlyArray<string>) =>
						sendRequest(apiFetch, {
							method: "POST",
							path: `/v1/sessions/${session.id}/events`,
							headers: { ...AUTH_HEADERS, "idempotency-key": key },
							body: {
								events: [{ id, type: "user.message", content: blocks.flatMap(messageContent) }],
							},
						})

					expect((yield* send("batch-empty", "evt-empty", [""])).status).toBe(400)
					const blocks = ["", "hello", "again"]
					const content = blocks.flatMap(messageContent)
					const first = yield* send("batch-1", "evt-1", blocks)
					expect(first.status).toBe(200)
					const accepted = (yield* Effect.promise(() => first.json())) as unknown
					expect(accepted).toMatchObject({ data: [{ type: "user.message", content }] })
					const repartitioned = yield* send("batch-layout", "evt-1", [blocks.join("\n")])
					expect(repartitioned.status).toBe(409)
					expect(yield* Effect.promise(() => repartitioned.text())).toContain(
						"Event id was already used for a different event.",
					)
					const archived = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${session.id}/archive`,
						headers: AUTH_HEADERS,
					})
					expect(archived.status).toBe(200)

					const replay = yield* send("batch-2", "evt-1", blocks)
					expect(replay.status).toBe(200)
					expect(yield* Effect.promise(() => replay.json())).toEqual(accepted)

					const history = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${session.id}/events`,
						headers: AUTH_HEADERS,
					})
					expect(history.status).toBe(200)
					expect(yield* Effect.promise(() => history.json())).toMatchObject({
						data: expect.arrayContaining([
							expect.objectContaining({ type: "user.message", content }),
						]),
					})
					const fresh = yield* send("batch-3", "evt-2", ["again"])
					expect(fresh.status).toBe(409)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("deduplicates retried user.message and user.interrupt events via client event id or Idempotency-Key after an unconfirmed send", async () => {
		const seenPrompts: Array<string> = []
		let markInterruptibleStarted: () => void = () => undefined
		const interruptibleStarted = new Promise<void>((resolve) => {
			markInterruptibleStarted = resolve
		})

		const { layer, closeAll } = makePiDurableTestLayer(async (model, context, signal) => {
			const prompt = extractLastUserText(context)
			seenPrompts.push(prompt)
			if (prompt === "hold-for-interrupt") {
				markInterruptibleStarted()
				await new Promise<void>((resolve) => {
					if (signal?.aborted) {
						resolve()
						return
					}
					signal?.addEventListener("abort", () => resolve(), { once: true })
				})
				return { ...makeAssistantReply(model, null, "", 0, 0), stopReason: "aborted" as const }
			}
			return makeAssistantReply(model, null, `ok:${prompt}`, 4, 2)
		})

		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const real = yield* SessionRunner
					let dropReceiptOnSend = Number.POSITIVE_INFINITY
					let sends = 0
					const wrapRunnerSend = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
						Effect.suspend(() => {
							const sendNumber = ++sends
							if (sendNumber === dropReceiptOnSend) {
								return effect.pipe(
									Effect.andThen(Effect.die(new Error("receipt lost after commit"))),
								)
							}
							return effect
						})
					const dropAfterCommit: typeof real = {
						...real,
						sendUserMessage: (input) => wrapRunnerSend(real.sendUserMessage(input)),
						sendUserInterrupt: (input) => wrapRunnerSend(real.sendUserInterrupt(input)),
					}
					const { fetch: apiFetch } = yield* makeApiHandler.pipe(
						Effect.provideService(SessionRunner, dropAfterCommit),
					)
					const waitIdle = (sessionId: string, expectedTurn: number) =>
						Effect.gen(function* () {
							for (let attempt = 0; attempt < 400; attempt++) {
								const res = yield* sendRequest(apiFetch, {
									method: "GET",
									path: `/v1/sessions/${sessionId}`,
									headers: AUTH_HEADERS,
								})
								const body = (yield* Effect.promise(() => res.json())) as {
									status: string
									turn: number
								}
								if (body.status === "idle" && body.turn >= expectedTurn) {
									return body
								}
								yield* Effect.sleep("5 millis")
							}
							throw new Error(`Session ${sessionId} did not settle to turn ${expectedTurn}`)
						})

					const sessA = yield* createIdleSession(apiFetch)
					dropReceiptOnSend = sends + 2
					const firstBatchRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${sessA.id}/events`,
						headers: AUTH_HEADERS,
						body: {
							events: [
								{
									id: "evt-a1",
									type: "user.message",
									content: [{ type: "text", text: "msg-a1" }],
								},
								{
									id: "evt-a2",
									type: "user.message",
									content: [{ type: "text", text: "msg-a2" }],
								},
							],
						},
					})
					expect(firstBatchRes.status).toBe(500)
					const firstBatchBody = (yield* Effect.promise(() => firstBatchRes.json())) as {
						accepted: ReadonlyArray<{ id?: string; turn?: number }>
						unconfirmed_index?: number
					}
					expect(firstBatchBody.accepted).toHaveLength(1)
					expect(firstBatchBody.accepted[0]).toMatchObject({
						id: expect.stringContaining(`sevt_${sessA.id}_input_`),
						processed_at: null,
						turn: 1,
					})
					expect(firstBatchBody.unconfirmed_index).toBe(1)

					const suffixRetryRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${sessA.id}/events`,
						headers: AUTH_HEADERS,
						body: {
							events: [
								{
									id: "evt-a2",
									type: "user.message",
									content: [{ type: "text", text: "msg-a2" }],
								},
							],
						},
					})
					expect(suffixRetryRes.status).toBe(200)
					const suffixRetryBody = (yield* Effect.promise(() => suffixRetryRes.json())) as {
						data: ReadonlyArray<{
							id?: string
							type: string
							turn: number
							queued: boolean
							content: ReadonlyArray<{ type: string; text: string }>
						}>
					}
					expect(suffixRetryBody).toEqual({
						data: [
							{
								id: expect.stringContaining(`sevt_${sessA.id}_input_`),
								processed_at: null,
								type: "user.message",
								turn: 2,
								queued: expect.any(Boolean),
								scheduled_for: null,
								content: [{ type: "text", text: "msg-a2" }],
							},
						],
					})
					const evtA2Queued = suffixRetryBody.data[0]?.queued

					const fullRetryRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${sessA.id}/events`,
						headers: AUTH_HEADERS,
						body: {
							events: [
								{
									id: "evt-a1",
									type: "user.message",
									content: [{ type: "text", text: "msg-a1" }],
								},
								{
									id: "evt-a2",
									type: "user.message",
									content: [{ type: "text", text: "msg-a2" }],
								},
							],
						},
					})
					expect(fullRetryRes.status).toBe(200)
					expect(yield* Effect.promise(() => fullRetryRes.json())).toEqual({
						data: [
							{
								id: firstBatchBody.accepted[0]?.id,
								processed_at: null,
								type: "user.message",
								turn: 1,
								queued: false,
								queue_reason: null,
								queue_position: null,
								scheduled_for: null,
								content: [{ type: "text", text: "msg-a1" }],
							},
							{
								id: suffixRetryBody.data[0]?.id,
								processed_at: null,
								type: "user.message",
								turn: 2,
								queued: evtA2Queued,
								scheduled_for: null,
								content: [{ type: "text", text: "msg-a2" }],
							},
						],
					})

					const settledA = yield* waitIdle(sessA.id, 2)
					expect(settledA.turn).toBe(2)
					const eventsARes = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${sessA.id}/events`,
						headers: AUTH_HEADERS,
					})
					const eventsA = (
						(yield* Effect.promise(() => eventsARes.json())) as {
							data: ReadonlyArray<{
								id: string
								type: string
								content?: ReadonlyArray<{ text: string }>
							}>
						}
					).data
					const userMessagesA = eventsA
						.filter((e) => e.type === "user.message")
						.map((e) => e.content?.[0]?.text)
					expect(userMessagesA).toEqual(["msg-a1", "msg-a2"])
					expect(eventsA.filter((e) => e.type === "user.message").map(({ id }) => id)).toEqual([
						firstBatchBody.accepted[0]?.id,
						suffixRetryBody.data[0]?.id,
					])
					expect(seenPrompts).toEqual(["msg-a1", "msg-a2"])

					const conflictTextRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${sessA.id}/events`,
						headers: AUTH_HEADERS,
						body: {
							events: [
								{
									id: "evt-a1",
									type: "user.message",
									content: [{ type: "text", text: "different-text" }],
								},
							],
						},
					})
					expect(conflictTextRes.status).toBe(409)

					const conflictTypeRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${sessA.id}/events`,
						headers: AUTH_HEADERS,
						body: { events: [{ id: "evt-a1", type: "user.interrupt" }] },
					})
					expect(conflictTypeRes.status).toBe(409)

					const dupInBatchRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${sessA.id}/events`,
						headers: AUTH_HEADERS,
						body: {
							events: [
								{ id: "dup-1", type: "user.message", content: [{ type: "text", text: "x" }] },
								{ id: "dup-1", type: "user.message", content: [{ type: "text", text: "y" }] },
							],
						},
					})
					expect(dupInBatchRes.status).toBe(400)

					const sessB = yield* createIdleSession(apiFetch)
					const batchPayloadB = {
						events: [
							{ type: "user.message", content: [{ type: "text", text: "msg-b1" }] },
							{ type: "user.message", content: [{ type: "text", text: "msg-b2" }] },
						],
					}
					dropReceiptOnSend = sends + 2
					const keyFirstRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${sessB.id}/events`,
						headers: { ...AUTH_HEADERS, "idempotency-key": "batch-key-b" },
						body: batchPayloadB,
					})
					expect(keyFirstRes.status).toBe(500)
					const keyFirstBody = (yield* Effect.promise(() => keyFirstRes.json())) as {
						unconfirmed_index?: number
					}
					expect(keyFirstBody.unconfirmed_index).toBe(1)

					const keyRetryRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${sessB.id}/events`,
						headers: { ...AUTH_HEADERS, "idempotency-key": "batch-key-b" },
						body: batchPayloadB,
					})
					expect(keyRetryRes.status).toBe(200)
					expect(yield* Effect.promise(() => keyRetryRes.json())).toEqual({
						data: [
							{
								id: expect.stringContaining(`sevt_${sessB.id}_input_`),
								processed_at: null,
								type: "user.message",
								turn: 1,
								queued: false,
								queue_reason: null,
								queue_position: null,
								scheduled_for: null,
								content: [{ type: "text", text: "msg-b1" }],
							},
							{
								id: expect.stringContaining(`sevt_${sessB.id}_input_`),
								processed_at: null,
								type: "user.message",
								turn: 2,
								queued: expect.any(Boolean),
								scheduled_for: null,
								content: [{ type: "text", text: "msg-b2" }],
							},
						],
					})
					const settledB = yield* waitIdle(sessB.id, 2)
					expect(settledB.turn).toBe(2)
					const eventsBRes = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${sessB.id}/events`,
						headers: AUTH_HEADERS,
					})
					const eventsB = (
						(yield* Effect.promise(() => eventsBRes.json())) as {
							data: ReadonlyArray<{ type: string; content?: ReadonlyArray<{ text: string }> }>
						}
					).data
					expect(
						eventsB.filter((e) => e.type === "user.message").map((e) => e.content?.[0]?.text),
					).toEqual(["msg-b1", "msg-b2"])
					expect(seenPrompts).toEqual(["msg-a1", "msg-a2", "msg-b1", "msg-b2"])

					const sessC = yield* createIdleSession(apiFetch)
					yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${sessC.id}/events`,
						headers: AUTH_HEADERS,
						body: {
							events: [
								{
									id: "evt-c1",
									type: "user.message",
									content: [{ type: "text", text: "hold-for-interrupt" }],
								},
							],
						},
					})
					yield* Effect.promise(() => interruptibleStarted)

					dropReceiptOnSend = sends + 1
					const interruptLostRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${sessC.id}/events`,
						headers: AUTH_HEADERS,
						body: { events: [{ id: "int-c1", type: "user.interrupt" }] },
					})
					expect(interruptLostRes.status).toBe(500)
					expect(yield* Effect.promise(() => interruptLostRes.json())).toMatchObject({
						unconfirmed_index: 0,
					})

					yield* waitIdle(sessC.id, 1)

					const interruptRetryRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${sessC.id}/events`,
						headers: AUTH_HEADERS,
						body: { events: [{ id: "int-c1", type: "user.interrupt" }] },
					})
					expect(interruptRetryRes.status).toBe(200)
					expect(yield* Effect.promise(() => interruptRetryRes.json())).toEqual({
						data: [
							{
								id: expect.stringContaining(`sevt_${sessC.id}_input_`),
								type: "user.interrupt",
								processed_at: null,
							},
						],
					})

					const interruptConflictRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${sessC.id}/events`,
						headers: AUTH_HEADERS,
						body: {
							events: [
								{
									id: "int-c1",
									type: "user.message",
									content: [{ type: "text", text: "should-conflict" }],
								},
							],
						},
					})
					expect(interruptConflictRes.status).toBe(409)

					const eventsCRes = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${sessC.id}/events`,
						headers: AUTH_HEADERS,
					})
					const eventsC = (
						(yield* Effect.promise(() => eventsCRes.json())) as {
							data: ReadonlyArray<{ type: string }>
						}
					).data
					expect(eventsC.filter((e) => e.type === "user.interrupt")).toHaveLength(1)

					const sessD = yield* createIdleSession(apiFetch)
					const batchD1 = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${sessD.id}/events`,
						headers: { ...AUTH_HEADERS, "idempotency-key": "bind-key-d1" },
						body: {
							events: [{ type: "user.message", content: [{ type: "text", text: "only-a" }] }],
						},
					})
					expect(batchD1.status).toBe(200)

					const batchD1Extended = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${sessD.id}/events`,
						headers: { ...AUTH_HEADERS, "idempotency-key": "bind-key-d1" },
						body: {
							events: [
								{ type: "user.message", content: [{ type: "text", text: "only-a" }] },
								{ type: "user.message", content: [{ type: "text", text: "extra-b" }] },
							],
						},
					})
					expect(batchD1Extended.status).toBe(409)
					yield* waitIdle(sessD.id, 1)

					const batchD2 = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${sessD.id}/events`,
						headers: { ...AUTH_HEADERS, "idempotency-key": "bind-key-d2" },
						body: {
							events: [
								{
									id: "exp-1",
									type: "user.message",
									content: [{ type: "text", text: "explicit-1" }],
								},
							],
						},
					})
					expect(batchD2.status).toBe(200)

					const batchD2Bypass = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${sessD.id}/events`,
						headers: { ...AUTH_HEADERS, "idempotency-key": "bind-key-d2" },
						body: {
							events: [
								{
									id: "exp-1",
									type: "user.message",
									content: [{ type: "text", text: "explicit-1" }],
								},
								{
									id: "exp-2",
									type: "user.message",
									content: [{ type: "text", text: "explicit-2-must-not-commit" }],
								},
							],
						},
					})
					expect(batchD2Bypass.status).toBe(409)
					yield* waitIdle(sessD.id, 2)

					const batchD3Payload = {
						events: [
							{
								id: "exp-3a",
								type: "user.message",
								content: [{ type: "text", text: "resume-a" }],
							},
							{
								id: "exp-3b",
								type: "user.message",
								content: [{ type: "text", text: "resume-b" }],
							},
						],
					}
					dropReceiptOnSend = sends + 2
					const batchD3Fail = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${sessD.id}/events`,
						headers: { ...AUTH_HEADERS, "idempotency-key": "bind-key-d3" },
						body: batchD3Payload,
					})
					expect(batchD3Fail.status).toBe(500)

					const batchD3Short = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${sessD.id}/events`,
						headers: { ...AUTH_HEADERS, "idempotency-key": "bind-key-d3" },
						body: { events: [batchD3Payload.events[1]] },
					})
					expect(batchD3Short.status).toBe(409)

					const batchD3Identical = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${sessD.id}/events`,
						headers: { ...AUTH_HEADERS, "idempotency-key": "bind-key-d3" },
						body: batchD3Payload,
					})
					expect(batchD3Identical.status).toBe(200)

					yield* waitIdle(sessD.id, 4)
					const eventsDRes = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${sessD.id}/events`,
						headers: AUTH_HEADERS,
					})
					const eventsD = (
						(yield* Effect.promise(() => eventsDRes.json())) as {
							data: ReadonlyArray<{ type: string; content?: ReadonlyArray<{ text: string }> }>
						}
					).data
					expect(
						eventsD.filter((e) => e.type === "user.message").map((e) => e.content?.[0]?.text),
					).toEqual(["only-a", "explicit-1", "resume-a", "resume-b"])

					const sessE = yield* createIdleSession(apiFetch)
					const batchE = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${sessE.id}/events`,
						headers: { ...AUTH_HEADERS, "idempotency-key": "bind-key-d1" },
						body: {
							events: [
								{ type: "user.message", content: [{ type: "text", text: "different-session" }] },
							],
						},
					})
					expect(batchE.status).toBe(200)

					const missingSessionRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/sessions/sess_does_not_exist/events",
						headers: { ...AUTH_HEADERS, "idempotency-key": "missing-key" },
						body: {
							events: [{ type: "user.message", content: [{ type: "text", text: "nope" }] }],
						},
					})
					expect(missingSessionRes.status).toBe(404)

					const sessG = yield* createIdleSession(apiFetch)
					const batchG = {
						events: [{ type: "user.message", content: [{ type: "text", text: "claim-lost" }] }],
					}
					dropReceiptOnSend = sends + 1
					const claimLostRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${sessG.id}/events`,
						headers: { ...AUTH_HEADERS, "idempotency-key": "claim-lost-key" },
						body: batchG,
					})
					expect(claimLostRes.status).toBe(500)
					const claimRetryRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${sessG.id}/events`,
						headers: { ...AUTH_HEADERS, "idempotency-key": "claim-lost-key" },
						body: batchG,
					})
					expect(claimRetryRes.status).toBe(200)
					yield* waitIdle(sessG.id, 1)

					const racing = (key: string, text: string) =>
						sendRequest(apiFetch, {
							method: "POST",
							path: `/v1/sessions/${sessG.id}/events`,
							headers: { ...AUTH_HEADERS, "idempotency-key": key },
							body: { events: [{ type: "user.message", content: [{ type: "text", text }] }] },
						})
					const sameBody = yield* Effect.all(
						[racing("race-same", "race-same"), racing("race-same", "race-same")],
						{ concurrency: "unbounded" },
					)
					expect(sameBody.map((res) => res.status)).toEqual([200, 200])
					yield* waitIdle(sessG.id, 2)
					const differentBody = yield* Effect.all(
						[racing("race-diff", "race-diff-a"), racing("race-diff", "race-diff-b")],
						{ concurrency: "unbounded" },
					)
					expect(differentBody.map((res) => res.status).toSorted((a, b) => a - b)).toEqual([
						200, 409,
					])
					yield* waitIdle(sessG.id, 3)
					const eventsGRes = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${sessG.id}/events`,
						headers: AUTH_HEADERS,
					})
					const eventsG = (
						(yield* Effect.promise(() => eventsGRes.json())) as {
							data: ReadonlyArray<{ type: string; content?: ReadonlyArray<{ text: string }> }>
						}
					).data
					const committedG = eventsG
						.filter((e) => e.type === "user.message")
						.map((e) => e.content?.[0]?.text)
					expect(committedG.slice(0, 2)).toEqual(["claim-lost", "race-same"])
					expect(committedG).toHaveLength(3)
					expect(["race-diff-a", "race-diff-b"]).toContain(committedG[2])

					const sessF = yield* createIdleSession(apiFetch)
					const schemaFailure = yield* Effect.flip(
						Schema.decodeUnknownEffect(Schema.Finite)("not-a-number"),
					)
					let failWithSchemaErrorOnce = true
					const corruptReceiptRunner: typeof real = {
						...real,
						sendUserMessage: (input) =>
							Effect.suspend(() => {
								if (failWithSchemaErrorOnce) {
									failWithSchemaErrorOnce = false
									return real.sendUserMessage(input).pipe(Effect.andThen(Effect.die(schemaFailure)))
								}
								return real.sendUserMessage(input)
							}),
					}
					const { fetch: corruptFetch } = yield* makeApiHandler.pipe(
						Effect.provideService(SessionRunner, corruptReceiptRunner),
					)
					const corruptRes = yield* sendRequest(corruptFetch, {
						method: "POST",
						path: `/v1/sessions/${sessF.id}/events`,
						headers: AUTH_HEADERS,
						body: {
							events: [
								{
									id: "evt-f1",
									type: "user.message",
									content: [{ type: "text", text: "commit-then-schema-error" }],
								},
							],
						},
					})
					expect(corruptRes.status).toBe(500)
					expect(yield* Effect.promise(() => corruptRes.json())).toMatchObject({
						unconfirmed_index: 0,
					})

					const recoveredFRes = yield* sendRequest(corruptFetch, {
						method: "POST",
						path: `/v1/sessions/${sessF.id}/events`,
						headers: AUTH_HEADERS,
						body: {
							events: [
								{
									id: "evt-f1",
									type: "user.message",
									content: [{ type: "text", text: "commit-then-schema-error" }],
								},
							],
						},
					})
					expect(recoveredFRes.status).toBe(200)
					yield* waitIdle(sessF.id, 1)
					const eventsFRes = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${sessF.id}/events`,
						headers: AUTH_HEADERS,
					})
					const eventsF = (
						(yield* Effect.promise(() => eventsFRes.json())) as {
							data: ReadonlyArray<{ type: string }>
						}
					).data
					expect(eventsF.filter((e) => e.type === "user.message")).toHaveLength(1)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("enforces ResourceId length limits on session creation and accepts 256-char agent and environment IDs", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const tenants = yield* TenantClient
					const tenant = tenants.forTenant(DEFAULT_WORKSPACE_ID)
					const overLimit = "a".repeat(257)
					const atLimitAgent = AgentId.make("a".repeat(256))
					const atLimitEnv = EnvironmentId.make("e".repeat(256))

					expect(
						(yield* sendRequest(apiFetch, {
							method: "POST",
							path: "/v1/sessions",
							headers: AUTH_HEADERS,
							body: { agent: overLimit, environment_id: "env_1" },
						})).status,
					).toBe(400)

					expect(
						(yield* sendRequest(apiFetch, {
							method: "POST",
							path: "/v1/sessions",
							headers: AUTH_HEADERS,
							body: { agent: "agent_1", environment_id: overLimit },
						})).status,
					).toBe(400)

					yield* tenant.createAgentV2({
						id: atLimitAgent,
						workspace_id: DEFAULT_WORKSPACE_ID,
						version_id: AgentVersionId.make("aver_max_1"),
						name: "Max Len Agent",
						harness: "pi",
						replies_only: false,
						model_id: "gpt-4o-mini",
						provider_credential_id: "",
						model_effort: "",
						has_system: false,
						system: "",
						has_description: false,
						description: "",
						mcp_servers: NO_MCP_SERVERS,
						tools: NO_AGENT_TOOLS,
						skills: "[]",
						skill_history: "[]",
						subagents: NO_AGENT_SUBAGENTS,
						metadata_json: "{}",
					})
					yield* tenants.directory.registerAgentDirectory(atLimitAgent, DEFAULT_WORKSPACE_ID)

					yield* tenant.createEnvironmentV2({
						id: atLimitEnv,
						workspace_id: DEFAULT_WORKSPACE_ID,
						name: "Max Len Env",
						description: null,
						config_json: JSON.stringify({ type: "cloud", networking: { type: "unrestricted" } }),
						metadata_json: "{}",
					})
					yield* tenants.directory.registerEnvironmentDirectory(atLimitEnv, DEFAULT_WORKSPACE_ID)

					const created = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/sessions",
						headers: AUTH_HEADERS,
						body: { agent: atLimitAgent, environment_id: atLimitEnv },
					})
					expect(created.status).toBe(201)
					expect(yield* Effect.promise(() => created.json())).toMatchObject({
						agent: { id: atLimitAgent, version: 1 },
						environment_id: atLimitEnv,
					})
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("filters and paginates session events by type, order, and created_at bounds", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const session = yield* createIdleSession(apiFetch)
					const path = `/v1/sessions/${session.id}/events`
					yield* sendAndSettle(apiFetch, session.id, ["first turn"], 1)
					yield* sendAndSettle(apiFetch, session.id, ["second turn"], 2)

					const page = (query: string) =>
						sendRequest(apiFetch, {
							method: "GET",
							path: `${path}?${query}`,
							headers: AUTH_HEADERS,
						})
					const decodePage = Schema.decodeUnknownEffect(
						Schema.Struct({
							data: Schema.Array(
								Schema.Struct({
									id: Schema.String,
									seq: Schema.Int,
									type: Schema.String,
									created_at: Schema.String,
									processed_at: Schema.NullOr(Schema.String),
								}),
							),
							next_page: Schema.NullOr(Schema.String),
						}),
					)
					const readPage = (query: string) =>
						Effect.gen(function* () {
							const res = yield* page(query)
							expect(res.status).toBe(200)
							return yield* decodePage(yield* Effect.promise(() => res.json()))
						})
					const firstPage = yield* readPage("limit=1&types=user.message")
					expect(firstPage.data).toHaveLength(1)
					expect(firstPage.next_page).not.toBeNull()
					const secondPage = yield* readPage(
						`limit=1&types=user.message&page=${firstPage.next_page}`,
					)
					expect(secondPage.data).toHaveLength(1)
					expect(secondPage.next_page).toBeNull()
					expect(secondPage.data[0]!.seq).toBeGreaterThan(firstPage.data[0]!.seq)

					const reversePage = yield* readPage("types[]=user.message&order=desc&limit=10")
					expect(reversePage.data.map((e) => e.seq)).toEqual([
						secondPage.data[0]!.seq,
						firstPage.data[0]!.seq,
					])

					const idlePage = yield* readPage("types=session.status_idle&limit=10")
					expect(idlePage.data).toHaveLength(2)
					const t1 = idlePage.data[0]!.processed_at!
					const t2 = idlePage.data[1]!.processed_at!
					const bounded = yield* readPage(
						new URLSearchParams({
							types: "session.status_idle",
							"created_at[gte]": t1,
							"created_at[lte]": t2,
						}).toString(),
					)
					expect(bounded.data.map((e) => e.id)).toEqual(idlePage.data.map((e) => e.id))
					expect((yield* page("created_at%5Bgt%5D=not-a-date")).status).toBe(400)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("does not poll SessionClient while an SSE stream is idle, and closes on archive", async () => {
		let listCalls = 0
		let busOpens = 0

		const { layer: baseLayer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "unused", 1, 1),
		)
		const spyLayer = Layer.mergeAll(
			Layer.effect(
				SessionClient,
				Effect.map(SessionClient, (real) => ({
					...real,
					forSession: (sessionId) => {
						const stub = real.forSession(sessionId)
						return {
							...stub,
							listEvents: (opts) =>
								Effect.sync(() => {
									listCalls += 1
								}).pipe(Effect.andThen(stub.listEvents(opts))),
						}
					},
				})),
			),
			Layer.effect(
				SessionEventBus,
				Effect.map(SessionEventBus, (real) => ({
					...real,
					open: (sessionId) =>
						Effect.sync(() => {
							busOpens += 1
						}).pipe(Effect.andThen(real.open(sessionId))),
				})),
			),
		)
		const spiedLayer = spyLayer.pipe(Layer.provideMerge(baseLayer))

		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const runner = yield* SessionRunner
					const session = yield* createIdleSession(apiFetch)
					const sessionId = SessionId.make(session.id)

					listCalls = 0
					busOpens = 0
					const streamRes = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${session.id}/events/stream`,
						headers: AUTH_HEADERS,
					})
					expect(streamRes.status).toBe(200)
					expect(busOpens).toBe(1)

					const readerPromise = readSseUntil(
						streamRes,
						(evt) =>
							evt.type === "session.error" &&
							(evt.error as { message?: string } | undefined)?.message === "Wake idle stream",
					)

					listCalls = 0
					yield* Effect.sleep("250 millis")
					expect(listCalls).toBe(0)

					yield* appendTestNotice(runner, sessionId, "test-notice-wake", "Wake idle stream")
					const frames = yield* Effect.promise(() => readerPromise)
					expect(frames).toHaveLength(1)
					expect(listCalls).toBe(0)

					const futureStream = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${session.id}/events/stream?after=9999`,
						headers: AUTH_HEADERS,
					})
					expect(futureStream.status).toBe(200)
					listCalls = 0
					const futureDone = futureStream.text()
					yield* Effect.sleep("50 millis")
					expect(listCalls).toBe(0)

					const archiveRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${session.id}/archive`,
						headers: AUTH_HEADERS,
					})
					expect(archiveRes.status).toBe(200)
					const body = yield* Effect.promise(() => futureDone)
					expect(body).not.toContain("event: session.archived")
					expect(listCalls).toBe(0)
				}).pipe(Effect.scoped, Effect.provide(spiedLayer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("maps every emitted session event type to the exact public JSON", async () => {
		const at = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z")
		const sessionId = SessionId.make("sess_capture")
		const samples: ReadonlyArray<{
			readonly event: DomainSessionEvent
			readonly expectedJson: object
		}> = [
			{
				event: { _tag: "user.message", content: [{ type: "text", text: "Hello" }] },
				expectedJson: {
					id: `sevt_${sessionId}_1`,
					seq: 1,
					type: "user.message",
					created_at: "2026-01-01T00:00:00.000Z",
					processed_at: null,
					content: [{ type: "text", text: "Hello" }],
				},
			},
			{
				event: { _tag: "user.interrupt", turn: 1 },
				expectedJson: {
					id: `sevt_${sessionId}_2`,
					seq: 2,
					type: "user.interrupt",
					created_at: "2026-01-01T00:00:00.000Z",
					processed_at: null,
				},
			},
			{
				event: { _tag: "session.status_running", turn: 1 },
				expectedJson: {
					id: `sevt_${sessionId}_3`,
					seq: 3,
					type: "session.status_running",
					created_at: "2026-01-01T00:00:00.000Z",
					processed_at: "2026-01-01T00:00:00.000Z",
					turn: 1,
				},
			},
			{
				event: { _tag: "span.model_request_start", model_request_start_id: "sess_1:turn:1:req:1" },
				expectedJson: {
					id: `sevt_${sessionId}_4`,
					seq: 4,
					type: "span.model_request_start",
					created_at: "2026-01-01T00:00:00.000Z",
					processed_at: "2026-01-01T00:00:00.000Z",
					model_request_start_id: "sess_1:turn:1:req:1",
				},
			},
			{
				event: {
					_tag: "agent.tool_use",
					tool_use_id: "call_1",
					name: "read",
					input: { path: "/workspace/notes.md", lines: [1, 20] },
				},
				expectedJson: {
					id: `sevt_${sessionId}_tool_call_1`,
					seq: 5,
					type: "agent.tool_use",
					created_at: "2026-01-01T00:00:00.000Z",
					processed_at: "2026-01-01T00:00:00.000Z",
					tool_use_id: `sevt_${sessionId}_tool_call_1`,
					name: "read",
					input: { path: "/workspace/notes.md", lines: [1, 20] },
				},
			},
			{
				event: {
					_tag: "agent.tool_result",
					tool_use_id: "call_1",
					content: [{ type: "text", text: "# Notes" }],
					is_error: false,
					truncated: true,
				},
				expectedJson: {
					id: `sevt_${sessionId}_6`,
					seq: 6,
					type: "agent.tool_result",
					created_at: "2026-01-01T00:00:00.000Z",
					processed_at: "2026-01-01T00:00:00.000Z",
					tool_use_id: `sevt_${sessionId}_tool_call_1`,
					content: [{ type: "text", text: "# Notes" }],
					is_error: false,
					truncated: true,
				},
			},
			{
				event: { _tag: "agent.thinking" },
				expectedJson: {
					id: `sevt_${sessionId}_7`,
					seq: 7,
					type: "agent.thinking",
					created_at: "2026-01-01T00:00:00.000Z",
					processed_at: "2026-01-01T00:00:00.000Z",
				},
			},
			{
				event: { _tag: "agent.message", content: [{ type: "text", text: "Hi there" }] },
				expectedJson: {
					id: `sevt_${sessionId}_8`,
					seq: 8,
					type: "agent.message",
					created_at: "2026-01-01T00:00:00.000Z",
					processed_at: "2026-01-01T00:00:00.000Z",
					content: [{ type: "text", text: "Hi there" }],
				},
			},
			{
				event: {
					_tag: "agent.message",
					content: [{ type: "text", text: "Hi..." }],
					truncated: true,
				},
				expectedJson: {
					id: `sevt_${sessionId}_9`,
					seq: 9,
					type: "agent.message",
					created_at: "2026-01-01T00:00:00.000Z",
					processed_at: "2026-01-01T00:00:00.000Z",
					content: [{ type: "text", text: "Hi..." }],
					truncated: true,
				},
			},
			{
				event: {
					_tag: "span.model_request_end",
					model_request_start_id: "sess_1:turn:1:req:1",
					model_usage: { input_tokens: 10, output_tokens: 5 },
					is_error: false,
				},
				expectedJson: {
					id: `sevt_${sessionId}_10`,
					seq: 10,
					type: "span.model_request_end",
					created_at: "2026-01-01T00:00:00.000Z",
					processed_at: "2026-01-01T00:00:00.000Z",
					model_request_start_id: "sess_1:turn:1:req:1",
					model_usage: { input_tokens: 10, output_tokens: 5 },
					is_error: false,
					start_event_id: `sevt_${sessionId}_4`,
				},
			},
			{
				event: {
					_tag: "session.status_idle",
					stop_reason: { type: "end_turn" },
					turn: 1,
					event_ids: "[]",
					usage: { input_tokens: 10, output_tokens: 5 },
				},
				expectedJson: {
					id: `sevt_${sessionId}_11`,
					seq: 11,
					type: "session.status_idle",
					created_at: "2026-01-01T00:00:00.000Z",
					processed_at: "2026-01-01T00:00:00.000Z",
					stop_reason: { type: "end_turn" },
					turn: 1,
					stop_details: null,
					usage: { input_tokens: 10, output_tokens: 5 },
				},
			},
			{
				event: {
					_tag: "session.error",
					error: {
						type: "provider_error",
						message: "boom",
						retry_status: { type: "exhausted" },
					},
				},
				expectedJson: {
					id: `sevt_${sessionId}_12`,
					seq: 12,
					type: "session.error",
					created_at: "2026-01-01T00:00:00.000Z",
					processed_at: "2026-01-01T00:00:00.000Z",
					error: {
						type: "provider_error",
						message: "boom",
						retry_status: { type: "exhausted" },
					},
				},
			},
			{
				event: {
					_tag: "agent.mcp_tool_use",
					tool_use_id: "tu_9",
					mcp_server_name: "docs",
					name: "search",
					input: { query: "rate limits" },
				},
				expectedJson: {
					id: `sevt_${sessionId}_tool_tu_9`,
					seq: 13,
					type: "agent.mcp_tool_use",
					created_at: "2026-01-01T00:00:00.000Z",
					processed_at: "2026-01-01T00:00:00.000Z",
					tool_use_id: `sevt_${sessionId}_tool_tu_9`,
					mcp_server_name: "docs",
					name: "search",
					input: { query: "rate limits" },
				},
			},
			{
				event: {
					_tag: "agent.mcp_tool_result",
					tool_use_id: "tu_9",
					content: [{ type: "text", text: "60 per minute" }],
					is_error: false,
				},
				expectedJson: {
					id: `sevt_${sessionId}_14`,
					seq: 14,
					type: "agent.mcp_tool_result",
					created_at: "2026-01-01T00:00:00.000Z",
					processed_at: "2026-01-01T00:00:00.000Z",
					tool_use_id: `sevt_${sessionId}_tool_tu_9`,
					content: [{ type: "text", text: "60 per minute" }],
					is_error: false,
					mcp_tool_use_id: `sevt_${sessionId}_tool_tu_9`,
				},
			},
			{
				event: {
					_tag: "agent.custom_tool_use",
					tool_use_id: "tu_20",
					name: "lookup_order",
					input: { order: 42 },
				},
				expectedJson: {
					id: `sevt_${sessionId}_tool_tu_20`,
					seq: 15,
					type: "agent.custom_tool_use",
					created_at: "2026-01-01T00:00:00.000Z",
					processed_at: "2026-01-01T00:00:00.000Z",
					tool_use_id: `sevt_${sessionId}_tool_tu_20`,
					name: "lookup_order",
					input: { order: 42 },
				},
			},
			{
				event: {
					_tag: "session.status_idle",
					stop_reason: { type: "requires_action" },
					event_ids: encodeToolUseIds(["tu_20", "tu_21"]),
					turn: 1,
					usage: { input_tokens: 0, output_tokens: 0 },
				},
				expectedJson: {
					id: `sevt_${sessionId}_16`,
					seq: 16,
					type: "session.status_idle",
					created_at: "2026-01-01T00:00:00.000Z",
					processed_at: "2026-01-01T00:00:00.000Z",
					stop_reason: {
						type: "requires_action",
						event_ids: [`sevt_${sessionId}_tool_tu_20`, `sevt_${sessionId}_tool_tu_21`],
					},
					turn: 1,
					stop_details: null,
					usage: { input_tokens: 0, output_tokens: 0 },
				},
			},
			{
				event: {
					_tag: "user.tool_confirmation",
					processed_at: at,
					tool_use_id: "tu_21",
					result: "deny",
					deny_message: "No",
				},
				expectedJson: {
					id: `sevt_${sessionId}_17`,
					seq: 17,
					type: "user.tool_confirmation",
					created_at: "2026-01-01T00:00:00.000Z",
					processed_at: "2026-01-01T00:00:00.000Z",
					tool_use_id: `sevt_${sessionId}_tool_tu_21`,
					result: "deny",
					deny_message: "No",
				},
			},
			{
				event: {
					_tag: "user.custom_tool_result",
					processed_at: at,
					custom_tool_use_id: "tu_20",
					content: [{ type: "text", text: "shipped" }],
					is_error: true,
				},
				expectedJson: {
					id: `sevt_${sessionId}_18`,
					seq: 18,
					type: "user.custom_tool_result",
					created_at: "2026-01-01T00:00:00.000Z",
					processed_at: "2026-01-01T00:00:00.000Z",
					custom_tool_use_id: `sevt_${sessionId}_tool_tu_20`,
					content: [{ type: "text", text: "shipped" }],
					is_error: true,
				},
			},
			{
				event: { _tag: "session.status_terminated", event_ids: "[]" },
				expectedJson: {
					id: `sevt_${sessionId}_19`,
					seq: 19,
					type: "session.status_terminated",
					created_at: "2026-01-01T00:00:00.000Z",
					processed_at: "2026-01-01T00:00:00.000Z",
				},
			},
			{
				event: {
					_tag: "system.message",
					content: [{ type: "text", text: "Stay brief." }],
					processed_at: at,
				},
				expectedJson: {
					id: `sevt_${sessionId}_20`,
					seq: 20,
					type: "system.message",
					created_at: "2026-01-01T00:00:00.000Z",
					processed_at: "2026-01-01T00:00:00.000Z",
					content: [{ type: "text", text: "Stay brief." }],
				},
			},
			{
				event: { _tag: "session.archived" },
				expectedJson: {
					id: `sevt_${sessionId}_21`,
					seq: 21,
					type: "session.archived",
					created_at: "2026-01-01T00:00:00.000Z",
					processed_at: "2026-01-01T00:00:00.000Z",
				},
			},
			{
				event: { _tag: "user.message_cancelled", cancelled_event_id: `sevt_${sessionId}_input_x` },
				expectedJson: {
					id: `sevt_${sessionId}_22`,
					seq: 22,
					type: "user.message_cancelled",
					created_at: "2026-01-01T00:00:00.000Z",
					processed_at: "2026-01-01T00:00:00.000Z",
					cancelled_event_id: `sevt_${sessionId}_input_x`,
				},
			},
			{
				event: {
					_tag: "session.status_idle",
					turn: 3,
					stop_reason: { type: "budget_unavailable" },
					budget_stop: {
						reason: "unpriced_request",
						budget: { id: "bdg_team", name: "Team spend", scope_kind: "agent" },
					},
				},
				expectedJson: {
					id: `sevt_${sessionId}_23`,
					seq: 23,
					type: "session.status_idle",
					created_at: "2026-01-01T00:00:00.000Z",
					processed_at: "2026-01-01T00:00:00.000Z",
					stop_reason: { type: "budget_unavailable" },
					turn: 3,
					stop_details: null,
					budget_stop: {
						reason: "unpriced_request",
						budget: { id: "bdg_team", name: "Team spend", scope_kind: "agent" },
					},
					usage: { input_tokens: 0, output_tokens: 0 },
				},
			},
			{
				event: {
					_tag: "session.model_fallback",
					from: "anthropic/first",
					to: "openai/second",
					error_type: "model_overloaded",
				},
				expectedJson: {
					id: `sevt_${sessionId}_24`,
					seq: 24,
					type: "session.model_fallback",
					created_at: "2026-01-01T00:00:00.000Z",
					processed_at: "2026-01-01T00:00:00.000Z",
					from: "anthropic/first",
					to: "openai/second",
					error_type: "model_overloaded",
				},
			},
			{
				event: {
					_tag: "session.subagent_idle",
					subagent_session_id: "sess_child",
					subagent_turn: 2,
					subagent_stop_reason: { type: "end_turn" },
					subagent_usage: { input_tokens: 3, output_tokens: 4 },
				},
				expectedJson: {
					id: `sevt_${sessionId}_25`,
					seq: 25,
					type: "session.subagent_idle",
					created_at: "2026-01-01T00:00:00.000Z",
					processed_at: "2026-01-01T00:00:00.000Z",
					subagent_session_id: "sess_child",
					subagent_turn: 2,
					subagent_stop_reason: { type: "end_turn" },
					subagent_usage: { input_tokens: 3, output_tokens: 4 },
				},
			},
			{
				event: {
					_tag: "session.machine_used",
					reason: "background_process",
					machine: { started_at: at, duration_ms: 1200 },
				},
				expectedJson: {
					id: `sevt_${sessionId}_26`,
					seq: 26,
					type: "session.machine_used",
					created_at: "2026-01-01T00:00:00.000Z",
					processed_at: "2026-01-01T00:00:00.000Z",
					reason: "background_process",
					machine: { started_at: "2026-01-01T00:00:00.000Z", duration_ms: 1200 },
				},
			},
			{
				event: {
					_tag: "session.status_queued",
					turn: 2,
					reason: "running_session_limit",
					position: 3,
				},
				expectedJson: {
					id: `sevt_${sessionId}_27`,
					seq: 27,
					type: "session.status_queued",
					created_at: "2026-01-01T00:00:00.000Z",
					processed_at: "2026-01-01T00:00:00.000Z",
					turn: 2,
					reason: "running_session_limit",
					position: 3,
				},
			},
			{
				event: {
					_tag: "user.message_steered",
					steered_event_id: `sevt_${sessionId}_input_y`,
					turn: 3,
				},
				expectedJson: {
					id: `sevt_${sessionId}_28`,
					seq: 28,
					type: "user.message_steered",
					created_at: "2026-01-01T00:00:00.000Z",
					processed_at: "2026-01-01T00:00:00.000Z",
					steered_event_id: `sevt_${sessionId}_input_y`,
					turn: 3,
				},
			},
			{
				event: {
					_tag: "user.message_requeued",
					requeued_event_id: `sevt_${sessionId}_input_y`,
					turn: 4,
				},
				expectedJson: {
					id: `sevt_${sessionId}_29`,
					seq: 29,
					type: "user.message_requeued",
					created_at: "2026-01-01T00:00:00.000Z",
					processed_at: "2026-01-01T00:00:00.000Z",
					requeued_event_id: `sevt_${sessionId}_input_y`,
					turn: 4,
				},
			},
			{
				event: {
					_tag: "session.agent_updated",
					from_version: 1,
					to_version: 2,
					removed_resources: [
						{ type: "skill", id: "sesrsc_1", artifact_id: "art_1", version: 3, name: "review" },
					],
				},
				expectedJson: {
					id: `sevt_${sessionId}_30`,
					seq: 30,
					type: "session.agent_updated",
					created_at: "2026-01-01T00:00:00.000Z",
					processed_at: "2026-01-01T00:00:00.000Z",
					from_version: 1,
					to_version: 2,
					removed_resources: [
						{ type: "skill", id: "sesrsc_1", artifact_id: "art_1", version: 3, name: "review" },
					],
				},
			},
			{
				event: {
					_tag: "session.status_idle",
					turn: 4,
					stop_reason: { type: "interrupted" },
					interrupted_by_user: true,
				},
				expectedJson: {
					id: `sevt_${sessionId}_31`,
					seq: 31,
					type: "session.status_idle",
					created_at: "2026-01-01T00:00:00.000Z",
					processed_at: "2026-01-01T00:00:00.000Z",
					stop_reason: { type: "end_turn" },
					turn: 4,
					stop_details: null,
					interrupted: true,
					usage: { input_tokens: 0, output_tokens: 0 },
				},
			},
		]

		const expectedTags = [...SessionEventTypes.value.literals].toSorted()
		expect([...new Set(samples.map((sample) => sample.event._tag))].toSorted()).toEqual(
			expectedTags,
		)
		expect(SessionEvent.members).toHaveLength(expectedTags.length)

		const eventCodec = Schema.toCodecJson(SessionEvent)
		const encodeEvent = Schema.encodeSync(eventCodec)
		const decodeEvent = Schema.decodeUnknownSync(eventCodec)
		const entries = samples.map((sample, index) => ({
			event: sample.event,
			envelope: {
				id: sessionId,
				seq: index + 1,
				at,
				commandId: `cmd_${index + 1}`,
			},
		}))

		for (const [index, entry] of entries.entries()) {
			const expected = samples[index]!.expectedJson
			const startEventId =
				entry.event._tag === "span.model_request_end" ? `sevt_${sessionId}_4` : undefined
			const mapped = serializeSessionEvent(entry, undefined, startEventId)
			const encoded = encodeEvent(mapped)
			expect(encoded).toEqual(expected)
			expect(JSON.stringify(encoded)).toBe(JSON.stringify(expected))
			expect(decodeEvent(encoded)).toEqual(mapped)
		}
	})

	it("reads a custom tool call stored with an empty MCP server name, as older builds wrote it", () => {
		const sessionId = "sess_customtoolhistory"
		const mapped = serializeSessionEvent({
			envelope: {
				id: sessionId,
				seq: 4,
				at: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
				commandId: "cmd_4",
			},
			event: {
				_tag: "agent.custom_tool_use",
				tool_use_id: "tu_1_15",
				name: "lookup_order",
				input: { id: "1" },
				mcp_server_name: "",
			},
		})
		expect(mapped).toMatchObject({
			type: "agent.custom_tool_use",
			id: `sevt_${sessionId}_tool_tu_1_15`,
			name: "lookup_order",
		})
		expect(mapped).not.toHaveProperty("mcp_server_name")
	})

	it.each(["archived", "awaiting an action"] as const)(
		"refuses a create sent again when its messages were never stored and the session is %s",
		async (ended) => {
			let cut = true
			const { layer, closeAll } = makePiDurableTestLayer(
				async (model) => makeAssistantReply(model, null, "ok", 1, 1),
				{
					wrapSessionClient: (client) => ({
						forSession: (id) => {
							const stub = client.forSession(id)
							return {
								...stub,
								submitUserInput: (input) => {
									if (cut) {
										cut = false
										return Effect.die(new Error("The session object was cut off"))
									}
									if (ended === "awaiting an action" && input.inputId.includes("input_initial_")) {
										return Effect.succeed({ status: "paused" as const })
									}
									return stub.submitUserInput(input)
								},
							}
						},
					}),
				},
			)
			try {
				await Effect.runPromise(
					Effect.gen(function* () {
						const { fetch: apiFetch } = yield* makeApiHandler
						const post = (path: string, body: unknown, key?: string) =>
							sendRequest(apiFetch, {
								method: "POST",
								path,
								headers:
									key === undefined ? AUTH_HEADERS : { ...AUTH_HEADERS, "idempotency-key": key },
								body,
							}).pipe(
								Effect.flatMap((res) =>
									Effect.promise(async () => ({
										status: res.status,
										body: (await res.json()) as { readonly id: string },
									})),
								),
							)
						const agent = yield* post("/v1/agents", { name: "Agent", model: "gpt-4o-mini" })
						const environment = yield* post("/v1/environments", { name: "Env" })
						const create = post(
							"/v1/sessions",
							{
								agent: agent.body.id,
								environment_id: environment.body.id,
								initial_events: [{ type: "user.message", content: messageContent("First") }],
							},
							"create-refused",
						)
						expect((yield* create).status).toBe(500)
						const listed = yield* sendRequest(apiFetch, {
							method: "GET",
							path: "/v1/sessions",
							headers: AUTH_HEADERS,
						})
						const id = (
							(yield* Effect.promise(() => listed.json())) as {
								readonly data: ReadonlyArray<{ readonly id: string }>
							}
						).data[0]?.id
						expect(
							(yield* post(`/v1/sessions/${id}/events`, {
								events: [{ type: "user.message", content: messageContent("Another") }],
							})).status,
						).toBe(200)
						if (ended === "archived") {
							expect((yield* post(`/v1/sessions/${id}/archive`, {})).status).toBe(200)
						}
						for (let attempt = 0; attempt < 2; attempt += 1) {
							const again = yield* create
							expect(again.status).toBe(409)
							expect(JSON.stringify(again.body)).toContain(ended)
						}
					}).pipe(Effect.scoped, Effect.provide(layer)),
				)
			} finally {
				await closeAll()
			}
		},
	)

	it.each([
		["archived", 409, "is archived"],
		["paused", 409, "is awaiting an action"],
		["queue_full", 429, "messages waiting"],
	] as const)(
		"refuses a create when the session answers its first messages with %s",
		async (status, code, text) => {
			let asked = 0
			let refusing = true
			const { layer, closeAll } = makePiDurableTestLayer(
				async (model) => {
					asked += 1
					return makeAssistantReply(model, null, "ok", 1, 1)
				},
				{
					wrapSessionClient: (client) => ({
						forSession: (id) => {
							const session = client.forSession(id)
							return {
								...session,
								// A session that v0.0.9 archived is idle and has run no turn.
								getSnapshot: () =>
									Effect.map(session.getSnapshot(), (snapshot) =>
										snapshot === null || status !== "archived"
											? snapshot
											: {
													...snapshot,
													details: { ...snapshot.details, archived: true, archived_at: 1 },
												},
									),
								submitUserInput: (input) =>
									refusing
										? Effect.succeed(
												status === "queue_full" ? { status, queue_length: 32 } : { status },
											)
										: session.submitUserInput(input),
							}
						},
					}),
				},
			)
			try {
				await Effect.runPromise(
					Effect.gen(function* () {
						const { fetch: apiFetch } = yield* makeApiHandler
						const base = yield* createIdleSession(apiFetch)
						const read = yield* sendRequest(apiFetch, {
							method: "GET",
							path: `/v1/sessions/${base.id}`,
							headers: AUTH_HEADERS,
						})
						const { agent } = (yield* Effect.promise(() => read.json())) as {
							readonly agent: { readonly id: string }
						}
						const create = sendRequest(apiFetch, {
							method: "POST",
							path: "/v1/sessions",
							headers: { ...AUTH_HEADERS, "idempotency-key": "refused-by-the-session" },
							body: {
								agent: agent.id,
								environment_id: base.environment_id,
								initial_events: [{ type: "user.message", content: messageContent("First") }],
							},
						})
						for (let attempt = 0; attempt < 2; attempt += 1) {
							const refused = yield* create
							expect(refused.status).toBe(code)
							expect(yield* Effect.promise(() => refused.text())).toContain(text)
						}
						expect(asked).toBe(0)
						if (status !== "archived") {
							refusing = false
							expect((yield* create).status).toBe(201)
						}
					}).pipe(Effect.scoped, Effect.provide(layer)),
				)
			} finally {
				await closeAll()
			}
		},
	)

	it("creates a session and its initial events together and replays the same create", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model, context) =>
			makeAssistantReply(model, null, extractLastUserText(context), 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const base = yield* createIdleSession(apiFetch)
					const previous = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${base.id}`,
						headers: AUTH_HEADERS,
					})
					const { agent } = (yield* Effect.promise(() => previous.json())) as {
						agent: { id: string }
					}
					const create = (
						messages: ReadonlyArray<ReturnType<typeof messageContent>>,
						key = "create-with-initial-events",
					) =>
						sendRequest(apiFetch, {
							method: "POST",
							path: "/v1/sessions",
							headers: { ...AUTH_HEADERS, "idempotency-key": key },
							body: {
								agent: agent.id,
								environment_id: base.environment_id,
								initial_events: messages.map((content) => ({
									type: "user.message",
									content,
								})),
							},
						})

					const first = [...messageContent("first line"), ...messageContent("last line")]
					const messages = [
						first,
						...Array.from({ length: 49 }, (_, index) =>
							messageContent(`initial message ${index + 1}`),
						),
					]
					expect((yield* create([...messages, messageContent("one too many")])).status).toBe(400)
					expect((yield* create([...messages.slice(0, -1), messageContent("")])).status).toBe(400)
					const created = yield* create(messages)
					expect(created.status).toBe(201)
					const session = (yield* Effect.promise(() => created.json())) as { id: string }
					expect(session).toMatchObject({ status: "running", turn: 1 })

					const replay = yield* create(messages)
					expect(replay.status).toBe(201)
					expect(yield* Effect.promise(() => replay.json())).toEqual(session)
					const conflict = yield* create([
						messageContent("first line\nlast line"),
						...messages.slice(1),
					])
					expect(conflict.status).toBe(409)

					const listed = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${session.id}/events?limit=100`,
						headers: AUTH_HEADERS,
					})
					const { data } = (yield* Effect.promise(() => listed.json())) as {
						data: ReadonlyArray<{
							id: string
							type: string
							content: ReadonlyArray<{ text: string }>
						}>
					}
					expect(data.slice(0, messages.length).every(({ type }) => type === "user.message")).toBe(
						true,
					)
					expect(data[messages.length]?.type).toBe("session.status_running")
					const recorded = data.filter(({ type }) => type === "user.message")
					expect(recorded.map(({ content }) => content)).toEqual(messages)
					expect(new Set(recorded.map(({ id }) => id)).size).toBe(messages.length)
					yield* waitForSession(
						apiFetch,
						session.id,
						(current) => current.status === "idle" && current.turn === 1,
					)
					expect(
						(yield* sendRequest(apiFetch, {
							method: "POST",
							path: `/v1/sessions/${session.id}/archive`,
							headers: AUTH_HEADERS,
						})).status,
					).toBe(200)
					const archivedReplay = yield* create(messages)
					expect(archivedReplay.status).toBe(201)
					expect(yield* Effect.promise(() => archivedReplay.json())).toEqual(session)

					const blocks = [
						...messageContent("first"),
						...messageContent(""),
						...messageContent("last"),
					]
					const started = yield* create([blocks], "single-with-empty-block")
					expect(started.status).toBe(201)
					const single = (yield* Effect.promise(() => started.json())) as { id: string }
					const replayedSingle = yield* create([blocks], "single-with-empty-block")
					expect(replayedSingle.status).toBe(201)
					expect(yield* Effect.promise(() => replayedSingle.json())).toEqual(single)
					const singleStream = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${single.id}/events/stream`,
						headers: { ...AUTH_HEADERS, "last-event-id": "0" },
					})
					const frames = yield* Effect.promise(() =>
						readSseUntil(singleStream, (event) => event.type === "session.status_idle"),
					)
					expect(frames.find(({ event }) => event === "user.message")?.data).toMatchObject({
						content: blocks,
					})
					expect(frames.find(({ event }) => event === "agent.message")?.data).toMatchObject({
						content: [{ type: "text", text: "first\n\nlast" }],
					})
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("accepts full ASCII and bounded mixed initial messages before recording them in order", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const prototype = yield* createIdleSession(apiFetch)
					const retrieved = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${prototype.id}`,
						headers: AUTH_HEADERS,
					})
					const { agent } = (yield* Effect.promise(() => retrieved.json())) as {
						agent: { id: string }
					}
					const encoder = new TextEncoder()
					const latestSize = MAX_SESSION_INITIAL_MESSAGES_BYTES
					const bodyOf = (messages: ReadonlyArray<string>) =>
						JSON.stringify({
							agent: agent.id,
							environment_id: prototype.environment_id,
							title: "漢".repeat(MAX_TITLE_LENGTH),
							initial_events: asInitialEvents(messages),
						})
					const create = (key: string, rawBody: string) =>
						sendRequest(apiFetch, {
							method: "POST",
							path: "/v1/sessions",
							headers: { ...AUTH_HEADERS, "idempotency-key": key },
							rawBody,
						})
					const sessions = yield* SessionClient
					const sized = [
						["ascii", fullAsciiInitialMessages(), 819_451],
						["under", mixedInitialMessagesAt(latestSize - 1), latestSize - 1],
						["exact", mixedInitialMessagesAt(latestSize), latestSize],
					] as const
					for (const [key, messages, encodedBytes] of sized) {
						const rawBody = bodyOf(messages)
						expect(
							encoder.encode(encodeInitialMessages(messages.map(messageContent))).byteLength,
							key,
						).toBe(encodedBytes)
						expect(encoder.encode(rawBody).byteLength, key).toBeGreaterThan(encodedBytes)
						expect(encoder.encode(rawBody).byteLength, key).toBeLessThan(MAX_SESSION_BODY_BYTES)
						const response = yield* create(key, rawBody)
						expect(response.status, key).toBe(201)
						const session = (yield* Effect.promise(() => response.json())) as { id: string }
						const history = yield* sessions
							.forSession(session.id)
							.listEvents({ limit: 100, order: "asc" })
						const recorded = history.data.flatMap((row) => {
							if (row.type !== "user.message") {
								return []
							}
							const parsed = JSON.parse(row.payloadJson) as {
								content?: ReadonlyArray<{ text?: string }>
							}
							return (parsed.content ?? []).map(({ text }) => text ?? "")
						})
						expect(recorded, key).toHaveLength(messages.length)
						expect(
							recorded.every((message, index) => message === messages[index]),
							key,
						).toBe(true)
					}
					const tooLarge = mixedInitialMessagesAt(latestSize + 1)
					expect(
						encoder.encode(encodeInitialMessages(tooLarge.map(messageContent))).byteLength,
					).toBe(latestSize + 1)
					const contentRefused = yield* create("over", bodyOf(tooLarge))
					expect(contentRefused.status).toBe(413)
					expect(yield* Effect.promise(() => contentRefused.json())).toMatchObject({
						error: { message: expect.stringContaining("JSON-encoded text") },
					})
					const id = yield* idempotentId(yield* Digest.Digest, "sess", [
						"create",
						"session",
						"id",
						"over",
					])
					expect(
						(yield* sendRequest(apiFetch, {
							method: "GET",
							path: `/v1/sessions/${id}`,
							headers: AUTH_HEADERS,
						})).status,
					).toBe(404)

					const minimal = bodyOf(["Hello"])
					const padded =
						minimal + " ".repeat(MAX_SESSION_BODY_BYTES - encoder.encode(minimal).byteLength)
					expect((yield* create("wire-over", padded + " ")).status).toBe(413)
					expect((yield* create("wire-exact", padded)).status).toBe(201)
					expect((yield* create("wire-under", padded.slice(0, -1))).status).toBe(201)

					const blocks = Array.from({ length: 2000 }, () => ({ type: "text" as const, text: "x" }))
					const fragmented = Array.from({ length: MAX_SESSION_INITIAL_EVENTS }, () => ({
						type: "user.message",
						content: blocks,
					}))
					expect(
						encoder.encode(encodeInitialMessages(fragmented.map(({ content }) => content)))
							.byteLength,
					).toBeLessThan(latestSize)
					const fragmentedBody = JSON.stringify({
						agent: agent.id,
						environment_id: prototype.environment_id,
						initial_events: fragmented,
					})
					expect(encoder.encode(fragmentedBody).byteLength).toBeGreaterThan(MAX_SESSION_BODY_BYTES)
					const wireRefused = yield* create("fragmented", fragmentedBody)
					expect(wireRefused.status).toBe(413)
					expect(yield* Effect.promise(() => wireRefused.json())).toMatchObject({
						error: { message: `Request body exceeds ${MAX_SESSION_BODY_BYTES} bytes.` },
					})

					const automationBody = (text: string) => ({
						agent: agent.id,
						environment_id: prototype.environment_id,
						name: "Initial message size",
						initial_events: asInitialEvents([text]),
						schedule: { type: "cron", expression: "0 9 * * *", timezone: "UTC" },
					})
					const createAutomation = (text: string) =>
						sendRequest(apiFetch, {
							method: "POST",
							path: "/v1/automations",
							headers: { ...AUTH_HEADERS, "idempotency-key": "automation-initial-message-size" },
							body: automationBody(text),
						})
					const text = "漢".repeat(MAX_MESSAGE_TEXT_LENGTH)
					const oversized = yield* createAutomation(text + "x")
					expect(oversized.status).toBe(400)
					expect(yield* Effect.promise(() => oversized.json())).toMatchObject({
						error: { message: expect.stringContaining("combined text") },
					})
					const automated = yield* createAutomation(text)
					expect(automated.status).toBe(201)
					const automation = (yield* Effect.promise(() => automated.json())) as { id: string }
					const kicked = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/automations/${automation.id}/run`,
						headers: AUTH_HEADERS,
					})
					expect(kicked.status).toBe(201)
					const automatedSessionId = SessionId.make(`sess_${automation.id}_1`)
					yield* waitForSession(apiFetch, automatedSessionId, (s) => s.turn >= 1)
					const history = yield* sessions
						.forSession(automatedSessionId)
						.listEvents({ limit: 10, order: "asc" })
					const initial = history.data.find((row) => row.type === "user.message")
					const parsed =
						initial === undefined
							? undefined
							: (JSON.parse(initial.payloadJson) as {
									content?: ReadonlyArray<{ text?: string }>
								})
					expect(parsed?.content?.[0]?.text).toBe(text)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("enforces Idempotency-Key deduplication and payload conflict checks on session creates", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const realRunner = yield* SessionRunner
					const sessions = yield* SessionClient

					const admittedSessionIds: Array<string> = []
					const sentUserMessages: Array<string> = []
					let dropNextAdmitReceipt = false
					let dropNextUserMessageReceipt = false

					const wrappedRunner: typeof realRunner = {
						...realRunner,
						openSession: (input) =>
							Effect.suspend(() => {
								admittedSessionIds.push(input.session_id)
								const call = realRunner.openSession(input)
								if (dropNextAdmitReceipt) {
									dropNextAdmitReceipt = false
									return call.pipe(Effect.andThen(Effect.die(new Error("receipt lost"))))
								}
								return call
							}),
						sendUserMessage: (input) =>
							Effect.suspend(() => {
								const call = realRunner.sendUserMessage(input).pipe(
									Effect.tap(() =>
										Effect.sync(() => {
											sentUserMessages.push(input.text)
										}),
									),
								)
								if (dropNextUserMessageReceipt) {
									dropNextUserMessageReceipt = false
									return call.pipe(Effect.andThen(Effect.die(new Error("message receipt lost"))))
								}
								return call
							}),
					}

					const { fetch: apiFetch } = yield* makeApiHandler.pipe(
						Effect.provideService(SessionRunner, wrappedRunner),
					)

					const agentRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/agents",
						headers: AUTH_HEADERS,
						body: { name: "Session Agent", model: "gpt-4o-mini" },
					})
					const agent = (yield* Effect.promise(() => agentRes.json())) as { id: string }

					const envRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/environments",
						headers: AUTH_HEADERS,
						body: { name: "Session Env" },
					})
					const env = (yield* Effect.promise(() => envRes.json())) as { id: string }

					const invalidRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/sessions",
						headers: { ...AUTH_HEADERS, "idempotency-key": "sess-key-1" },
						body: { agent: agent.id, agent_id: "agent_other", environment_id: env.id },
					})
					expect(invalidRes.status).toBe(400)
					expect(admittedSessionIds).toHaveLength(0)

					const sessionPayload = {
						agent: agent.id,
						environment_id: env.id,
						title: "Idempotent Session",
					}
					dropNextAdmitReceipt = true
					const lostSessRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/sessions",
						headers: { ...AUTH_HEADERS, "idempotency-key": "sess-key-1" },
						body: sessionPayload,
					})
					expect(lostSessRes.status).toBe(500)

					const retrySessRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/sessions",
						headers: { ...AUTH_HEADERS, "idempotency-key": "sess-key-1" },
						body: sessionPayload,
					})
					expect(retrySessRes.status).toBe(201)
					const sess1 = (yield* Effect.promise(() => retrySessRes.json())) as {
						id: string
						agent: { id: string; version: number }
						created_at: string
					}
					expect(sess1.id).toMatch(/^sess_/)
					expect(sess1.agent).toMatchObject({ type: "agent", id: agent.id, version: 1 })

					const updateAgentRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/agents/${agent.id}`,
						headers: AUTH_HEADERS,
						body: { version: 1, name: "Session Agent v2" },
					})
					expect(updateAgentRes.status).toBe(200)

					const repeatSessRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/sessions",
						headers: { ...AUTH_HEADERS, "idempotency-key": "sess-key-1" },
						body: sessionPayload,
					})
					expect(repeatSessRes.status).toBe(201)
					expect(yield* Effect.promise(() => repeatSessRes.json())).toEqual(sess1)
					expect(new Set(admittedSessionIds)).toEqual(new Set([sess1.id]))
					expect((yield* sessions.forSession(sess1.id).getState()).status).toBe("idle")

					const eventsWithSameKeyRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${sess1.id}/events`,
						headers: { ...AUTH_HEADERS, "idempotency-key": "sess-key-1" },
						body: {
							events: [{ type: "user.message", content: [{ type: "text", text: "hi" }] }],
						},
					})
					expect(eventsWithSameKeyRes.status).toBe(200)
					for (let attempt = 0; attempt < 400; attempt++) {
						const res = yield* sendRequest(apiFetch, {
							method: "GET",
							path: `/v1/sessions/${sess1.id}`,
							headers: AUTH_HEADERS,
						})
						const current = (yield* Effect.promise(() => res.json())) as {
							status: string
							turn: number
						}
						if (current.status === "idle" && current.turn === 1) {
							break
						}
						yield* Effect.sleep("5 millis")
					}
					const archiveSessRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${sess1.id}/archive`,
						headers: AUTH_HEADERS,
					})
					expect(archiveSessRes.status).toBe(200)
					const archivedSess = (yield* Effect.promise(() => archiveSessRes.json())) as {
						status: string
						turn: number
						usage: { input_tokens: number; output_tokens: number }
						archived_at: string | null
					}
					expect(archivedSess.status).toBe("terminated")
					expect(archivedSess.turn).toBe(1)
					expect(archivedSess.usage).toEqual({ input_tokens: 1, output_tokens: 1 })
					expect(archivedSess.archived_at).not.toBeNull()

					const retryAfterArchiveRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/sessions",
						headers: { ...AUTH_HEADERS, "idempotency-key": "sess-key-1" },
						body: sessionPayload,
					})
					expect(retryAfterArchiveRes.status).toBe(201)
					expect(yield* Effect.promise(() => retryAfterArchiveRes.json())).toEqual(sess1)
					expect(new Set(admittedSessionIds)).toEqual(new Set([sess1.id]))

					const sessionBeforeConflict = yield* sessions.forSession(sess1.id).getState()
					const conflictSessRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/sessions",
						headers: { ...AUTH_HEADERS, "idempotency-key": "sess-key-1" },
						body: { ...sessionPayload, title: "Different Title" },
					})
					expect(conflictSessRes.status).toBe(409)
					expect(yield* Effect.promise(() => conflictSessRes.json())).toMatchObject({
						type: "error",
						error: { type: "conflict_error", code: "idempotency_key_reused" },
					})
					expect(new Set(admittedSessionIds)).toEqual(new Set([sess1.id]))
					expect(yield* sessions.forSession(sess1.id).getState()).toEqual(sessionBeforeConflict)

					const unkeyed1Res = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/sessions",
						headers: AUTH_HEADERS,
						body: sessionPayload,
					})
					const unkeyed2Res = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/sessions",
						headers: AUTH_HEADERS,
						body: sessionPayload,
					})
					expect(unkeyed1Res.status).toBe(201)
					expect(unkeyed2Res.status).toBe(201)
					const unkeyed1 = (yield* Effect.promise(() => unkeyed1Res.json())) as { id: string }
					const unkeyed2 = (yield* Effect.promise(() => unkeyed2Res.json())) as { id: string }
					expect(unkeyed1.id).not.toBe(unkeyed2.id)
					expect(unkeyed1.id).not.toBe(sess1.id)

					const generatedClient = yield* makeApiTestClient(apiFetch)
					const clientUnkeyedSess = yield* generatedClient.sessions.create({
						headers: {},
						payload: { agent: agent.id, environment_id: env.id, title: "Client Unkeyed Session" },
					})
					expect(clientUnkeyedSess.id).toMatch(/^sess_/)

					const sessCountBeforeClientKey = new Set(admittedSessionIds).size
					dropNextAdmitReceipt = true
					const lostClientSess = yield* generatedClient.sessions
						.create({
							headers: { "idempotency-key": "client-sess-key-1" },
							payload: { agent: agent.id, environment_id: env.id, title: "Client Keyed Session" },
						})
						.pipe(Effect.flip)
					expect(lostClientSess).toMatchObject({
						type: "error",
						error: { type: "internal_error" },
					})
					const clientKeyedSess1 = yield* generatedClient.sessions.create({
						headers: { "idempotency-key": "client-sess-key-1" },
						payload: { agent: agent.id, environment_id: env.id, title: "Client Keyed Session" },
					})
					const clientKeyedSess2 = yield* generatedClient.sessions.create({
						headers: { "idempotency-key": "client-sess-key-1" },
						payload: { agent: agent.id, environment_id: env.id, title: "Client Keyed Session" },
					})
					expect(clientKeyedSess2).toEqual(clientKeyedSess1)
					expect(new Set(admittedSessionIds).size).toBe(sessCountBeforeClientKey + 1)
					const clientKeyedSessConflict = yield* generatedClient.sessions
						.create({
							headers: { "idempotency-key": "client-sess-key-1" },
							payload: {
								agent: agent.id,
								environment_id: env.id,
								title: "Different Client Keyed Session",
							},
						})
						.pipe(Effect.flip)
					expect(clientKeyedSessConflict).toMatchObject({
						type: "error",
						error: { type: "conflict_error" },
					})

					const eventsSessionId = SessionId.make(clientKeyedSess1.id)
					dropNextUserMessageReceipt = true
					const lostKeyedBatch = yield* generatedClient.sessions
						.sendEvents({
							params: { session_id: eventsSessionId },
							headers: { "idempotency-key": "client-events-key-1" },
							payload: {
								events: [
									{ type: "user.message", content: [{ type: "text", text: "keyed batch" }] },
								],
							},
						})
						.pipe(Effect.flip)
					expect(lostKeyedBatch).toMatchObject({
						type: "error",
						error: { type: "internal_error" },
					})
					const retriedKeyedBatch = yield* generatedClient.sessions.sendEvents({
						params: { session_id: eventsSessionId },
						headers: { "idempotency-key": "client-events-key-1" },
						payload: {
							events: [{ type: "user.message", content: [{ type: "text", text: "keyed batch" }] }],
						},
					})
					expect(retriedKeyedBatch.data).toHaveLength(1)
					const keyedBatchConflict = yield* generatedClient.sessions
						.sendEvents({
							params: { session_id: eventsSessionId },
							headers: { "idempotency-key": "client-events-key-1" },
							payload: {
								events: [
									{ type: "user.message", content: [{ type: "text", text: "different batch" }] },
								],
							},
						})
						.pipe(Effect.flip)
					expect(keyedBatchConflict).toMatchObject({
						type: "error",
						error: { type: "conflict_error", code: "idempotency_key_reused" },
					})

					const explicitBatch = yield* generatedClient.sessions.sendEvents({
						params: { session_id: eventsSessionId },
						headers: { "idempotency-key": "client-events-explicit-key-1" },
						payload: {
							events: [
								{ type: "user.message", content: [{ type: "text", text: "explicit batch" }] },
							],
						},
					})
					expect(explicitBatch.data).toHaveLength(1)
					const explicitRetry = yield* generatedClient.sessions.sendEvents({
						params: { session_id: eventsSessionId },
						headers: { "idempotency-key": "client-events-explicit-key-1" },
						payload: {
							events: [
								{ type: "user.message", content: [{ type: "text", text: "explicit batch" }] },
							],
						},
					})
					expect(explicitRetry).toEqual(explicitBatch)

					const listedEvents = yield* generatedClient.sessions.listEvents({
						params: { session_id: eventsSessionId },
						query: {},
					})
					const userMessages = listedEvents.data.filter((event) => event.type === "user.message")
					expect(userMessages.map((event) => event.content[0])).toEqual([
						{ type: "text", text: "keyed batch" },
						{ type: "text", text: "explicit batch" },
					])
					const filtered = yield* generatedClient.sessions.listEvents({
						params: { session_id: eventsSessionId },
						query: { types: ["user.message"], order: "desc", limit: 1 },
					})
					expect(filtered.data.map((event) => event.id)).toEqual([userMessages[1]?.id])
					expect(filtered.next_page).toBeTypeOf("string")
					const next = yield* generatedClient.sessions.listEvents({
						params: { session_id: eventsSessionId },
						query: { types: ["user.message"], order: "desc", limit: 1, page: filtered.next_page! },
					})
					expect(next.data.map((event) => event.id)).toEqual([userMessages[0]?.id])
					expect(next.next_page).toBeNull()
					expect(sentUserMessages).toContain("keyed batch")
					expect(sentUserMessages).toContain("explicit batch")
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("names the agent, the agent version or the environment that does not exist", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "unused", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const created = (
						path: string,
						body: { readonly name: string; readonly model?: string },
					) =>
						sendRequest(apiFetch, { method: "POST", path, headers: AUTH_HEADERS, body }).pipe(
							Effect.flatMap((res) => Effect.promise(() => res.json() as Promise<{ id: string }>)),
						)
					const agent = yield* created("/v1/agents", { name: "Agent", model: "gpt-4o-mini" })
					const environment = yield* created("/v1/environments", { name: "Env" })
					const refusal = (body: {
						readonly agent:
							| string
							| { readonly type: "agent"; readonly id: string; readonly version: number }
						readonly environment_id: string
					}) =>
						sendRequest(apiFetch, {
							method: "POST",
							path: "/v1/sessions",
							headers: AUTH_HEADERS,
							body,
						}).pipe(
							Effect.flatMap((res) =>
								Effect.promise(async () => {
									const { error } = (await res.json()) as { error: { message: string } }
									return [res.status, error.message]
								}),
							),
						)
					expect(yield* refusal({ agent: "agent_gone", environment_id: environment.id })).toEqual([
						404,
						"Agent agent_gone not found.",
					])
					expect(yield* refusal({ agent: agent.id, environment_id: "env_gone" })).toEqual([
						404,
						"Environment env_gone not found.",
					])
					expect(yield* refusal({ agent: "agent_gone", environment_id: "env_gone" })).toEqual([
						404,
						"Agent agent_gone not found.",
					])
					expect(
						yield* refusal({
							agent: { type: "agent", id: agent.id, version: 7 },
							environment_id: environment.id,
						}),
					).toEqual([404, `Agent ${agent.id} has no version 7.`])
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})
})

describe("Session model change", () => {
	it("leaves the workspace alone, whose last turn already saved it", async () => {
		const { layer, closeAll, savedWorkspaces } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const { id } = yield* createIdleSession(apiFetch)
					yield* sendAndSettle(apiFetch, id, ["Hello"], 1)
					yield* sendAndSettle(apiFetch, id, ["Again"], 2)
					const saved = [...savedWorkspaces]
					expect(saved).toContain(`${id} 2`)
					const changed = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${id}/runtime`,
						headers: AUTH_HEADERS,
						body: { model: "gpt-4o-mini" },
					})
					expect(changed.status).toBe(200)
					expect(savedWorkspaces).toEqual(saved)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})
})

describe("Session delete", () => {
	it("erases every runtime generation and the event history, and keeps the ID taken", async () => {
		const { layer, closeAll, erasedConversations, unreachable, sessionClient } =
			makePiDurableTestLayer(async (model) => makeAssistantReply(model, null, "ok", 1, 1))
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const kept = yield* createIdleSession(apiFetch)
					const deleted = yield* createIdleSession(apiFetch)
					const call = (method: string, path: string, body?: unknown) =>
						sendRequest(apiFetch, {
							method,
							path,
							headers: AUTH_HEADERS,
							...(body === undefined ? {} : { body }),
						})
					const path = `/v1/sessions/${deleted.id}`
					yield* sendAndSettle(apiFetch, deleted.id, ["Hello"], 1)
					expect((yield* call("POST", `${path}/runtime`, { model: "gpt-4o-mini" })).status).toBe(
						200,
					)
					yield* sendAndSettle(apiFetch, deleted.id, ["Again"], 2)

					unreachable.add(conversationName(deleted.id, 1))
					const removed = yield* call("DELETE", path)
					expect(removed.status).toBe(200)
					expect(yield* Effect.promise(() => removed.json())).toEqual({
						id: deleted.id,
						type: "session_deleted",
					})
					expect((yield* call("GET", path)).status).toBe(404)
					expect(erasedConversations).not.toContain(conversationName(deleted.id, 1))

					// The deletion alarm keeps erasing until the runtime is reachable again.
					unreachable.delete(conversationName(deleted.id, 1))
					const now = yield* Clock.currentTimeMillis
					yield* Effect.promise(() =>
						sessionClient.controllerFor(deleted.id).fireAlarm(now + 3_600_000),
					)
					expect(new Set(erasedConversations)).toEqual(
						new Set([deleted.id, conversationName(deleted.id, 1)]),
					)

					for (const suffix of ["", "/events", "/outputs", "/resources"]) {
						expect((yield* call("GET", path + suffix)).status, suffix || "session").toBe(404)
					}
					expect((yield* call("DELETE", path)).status).toBe(404)
					expect((yield* call("POST", `${path}/archive`)).status).toBe(404)
					expect(
						(yield* call("POST", `${path}/events`, {
							events: [{ type: "user.message", content: messageContent("Back?") }],
						})).status,
					).toBe(404)
					const deletedStub = (yield* SessionClient).forSession(deleted.id)
					expect(yield* deletedStub.getSnapshot()).toBeNull()
					expect((yield* deletedStub.getDetails()).deleted).toBe(false)
					const history = yield* deletedStub.listEvents({ limit: 10, order: "asc" })
					expect(history.data).toEqual([])

					for (const includeArchived of [false, true]) {
						const listed = yield* call("GET", `/v1/sessions?include_archived=${includeArchived}`)
						const ids = (
							(yield* Effect.promise(() => listed.json())) as {
								readonly data: ReadonlyArray<{ readonly id: string }>
							}
						).data.map(({ id }) => id)
						expect(ids).toEqual([kept.id])
					}
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it.each(["delete", "archive"] as const)(
		"stops a previously archived turn before erasing it after %s",
		async (firstAction) => {
			const modelEntered = Promise.withResolvers<void>()
			const modelRelease = Promise.withResolvers<void>()
			const { layer, closeAll, actionDelivery, erasedConversations, sessionClient } =
				makePiDurableTestLayer(async (model, _context, signal) => {
					modelEntered.resolve()
					await Promise.race([
						modelRelease.promise,
						new Promise<void>((resolve) => {
							signal?.addEventListener("abort", () => resolve(), { once: true })
						}),
					])
					return makeAssistantReply(model, null, "late", 1, 1)
				})
			actionDelivery.beforeAbort = Effect.never
			try {
				await Effect.runPromise(
					Effect.gen(function* () {
						const { fetch: apiFetch } = yield* makeApiHandler
						const session = yield* createIdleSession(apiFetch)
						const path = `/v1/sessions/${session.id}`
						const sent = yield* sendRequest(apiFetch, {
							method: "POST",
							path: `${path}/events`,
							headers: AUTH_HEADERS,
							body: { events: [{ type: "user.message", content: messageContent("Wait") }] },
						})
						expect(sent.status).toBe(200)
						yield* Effect.promise(() => modelEntered.promise).pipe(Effect.timeout("5 seconds"))
						const remove = () =>
							sendRequest(apiFetch, { method: "DELETE", path, headers: AUTH_HEADERS })
						const first = yield* firstAction === "archive"
							? sendRequest(apiFetch, {
									method: "POST",
									path: `${path}/archive`,
									headers: AUTH_HEADERS,
								})
							: remove()
						expect(first.status).toBe(200)
						expect(erasedConversations).toEqual([])
						if (firstAction === "archive") {
							expect((yield* remove()).status).toBe(200)
							expect(erasedConversations).toEqual([])
						}
						expect(
							(yield* sendRequest(apiFetch, { method: "GET", path, headers: AUTH_HEADERS })).status,
						).toBe(404)
						// Each retry backs off up to an hour, so every firing lands past the one before.
						const fireAlarm = (hours: number) =>
							Effect.flatMap(Clock.currentTimeMillis, (now) =>
								Effect.promise(() =>
									sessionClient.controllerFor(session.id).fireAlarm(now + hours * 3_600_000),
								),
							)
						// The turn must stop before its runtime is erased, so the alarm retries both.
						yield* fireAlarm(1)
						expect(erasedConversations).toEqual([])

						actionDelivery.beforeAbort = Effect.void
						yield* fireAlarm(3)
						expect(erasedConversations).toEqual([session.id])
					}).pipe(Effect.scoped, Effect.provide(layer)),
				)
			} finally {
				modelRelease.resolve()
				await closeAll()
			}
		},
	)

	it("stops a running turn before erasing the session", async () => {
		const modelRelease = Promise.withResolvers<void>()
		const { layer, closeAll, erasedConversations } = makePiDurableTestLayer(
			async (model, _context, signal) => {
				await Promise.race([
					modelRelease.promise,
					new Promise<void>((resolve) => {
						signal?.addEventListener("abort", () => resolve())
					}),
				])
				return makeAssistantReply(model, null, "late", 1, 1)
			},
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const session = yield* createIdleSession(apiFetch)
					const path = `/v1/sessions/${session.id}`
					const sent = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `${path}/events`,
						headers: AUTH_HEADERS,
						body: { events: [{ type: "user.message", content: messageContent("Work") }] },
					})
					expect(sent.status).toBe(200)
					yield* waitForSession(apiFetch, session.id, (head) => head.status === "running")
					const removed = yield* sendRequest(apiFetch, {
						method: "DELETE",
						path,
						headers: AUTH_HEADERS,
					})
					expect(removed.status).toBe(200)
					expect(erasedConversations).toEqual([session.id])
					const read = yield* sendRequest(apiFetch, { method: "GET", path, headers: AUTH_HEADERS })
					expect(read.status).toBe(404)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			modelRelease.resolve()
			await closeAll()
		}
	})
})
