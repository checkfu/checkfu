import { NO_AGENT_TOOLS, NO_MCP_SERVERS } from "@checkfu/domain/Mcp/McpServers"
import * as Domain from "@alchemy.run/domain"
import * as InMemory from "@alchemy.run/domain/InMemory"
import { Agent } from "@checkfu/domain/Agent/Agent.aggregate"
import { AgentId } from "@checkfu/domain/Agent/Agent.id"
import { AgentVersionId } from "@checkfu/domain/Agent/AgentVersion.id"
import { AgentVersionByNumberView } from "@checkfu/domain/Agent/AgentVersionByNumberView.view"
import { AgentView } from "@checkfu/domain/Agent/AgentView.view"
import { ArchiveAgent } from "@checkfu/domain/Agent/ArchiveAgent.command"
import { CreateAgent } from "@checkfu/domain/Agent/CreateAgent.command"
import { CreateAgentDecision } from "@checkfu/domain/Agent/CreateAgent.decision"
import { UpdateAgent } from "@checkfu/domain/Agent/UpdateAgent.command"
import { UpdateAgentDecision } from "@checkfu/domain/Agent/UpdateAgent.decision"
import { DeleteEnvironment } from "@checkfu/domain/Environment/DeleteEnvironment.command"
import { Environment } from "@checkfu/domain/Environment/Environment.aggregate"
import { EnvironmentId } from "@checkfu/domain/Environment/Environment.id"
import { SessionErrorEvent } from "@checkfu/domain/Session/AbandonTurn.command"
import {
	ArchiveSession,
	FenceSessionAdmission,
	SessionArchived,
	SessionStatusTerminated,
} from "@checkfu/domain/Session/ArchiveSession.command"
import {
	AgentMessage,
	AgentThinking,
	SessionStatusIdle,
	SpanModelRequestEnd,
} from "@checkfu/domain/Session/CommitModelReply.command"
import { SpanModelRequestStart } from "@checkfu/domain/Session/RecordModelRequestStart.command"
import { RecordInitialMessage } from "@checkfu/domain/Session/RecordInitialMessage.command"
import {
	AgentMcpToolResult,
	AgentMcpToolUse,
	AgentToolResult,
	AgentToolUse,
	AgentCustomToolUse,
} from "@checkfu/domain/Session/RecordToolCall.command"
import { SystemMessage } from "@checkfu/domain/Session/SendSystemMessage.command"
import { encodeInitialMessages } from "@checkfu/domain/Session/InitialMessages"
import { AdmitSessionWithMessagesDecision } from "@checkfu/domain/Session/AdmitSessionWithMessages.decision"
import { AdmitMountedSessionDecision } from "@checkfu/domain/Session/AdmitMountedSession.decision"
import { UserInterrupt } from "@checkfu/domain/Session/SendUserInterrupt.command"
import { UserToolConfirmation } from "@checkfu/domain/Session/ConfirmTool.command"
import { UserCustomToolResult } from "@checkfu/domain/Session/ReturnCustomToolResult.command"
import { encodeToolUseIds } from "@checkfu/domain/Session/SessionTypes"
import {
	messageContent,
	SessionStatusRunning,
	UserMessage,
} from "@checkfu/domain/Session/SendUserMessage.command"
import { Session } from "@checkfu/domain/Session/Session.aggregate"
import { modelEventId, SessionId } from "@checkfu/domain/Session/Session.id"
import {
	SessionTurnCompletion,
	sessionTurnKey,
} from "@checkfu/domain/Session/SessionTurnCompletion.view"
import { emptySessionPreview, SessionView } from "@checkfu/domain/Session/SessionView.view"
import {
	MAX_EVENTS_BODY_BYTES,
	MAX_MESSAGE_TEXT_LENGTH,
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
import * as Arbitrary from "effect/Arbitrary"
import * as DateTime from "effect/DateTime"
import * as Deferred from "effect/Deferred"
import * as Digest from "effect/crypto/Digest"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Logger from "effect/Logger"
import * as Option from "effect/Option"
import * as Queue from "effect/Queue"
import * as Redacted from "effect/Redacted"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import {
	AdmitSession,
	AdmitSessionWithMessages,
} from "@checkfu/domain/Session/AdmitSession.command"
import { AdmitSessionDecision } from "@checkfu/domain/Session/AdmitSession.decision"
import { SessionEvent } from "../src/Http/Api.ts"
import { idempotentId } from "../src/Http/HttpHelpers.ts"
import {
	asInitialEvents,
	fullAsciiInitialMessages,
	mixedInitialMessagesAt,
} from "./helpers/SessionInitialMessages.ts"
import {
	AgentVersionWaitTimeout,
	SSE_CATCHUP_PAGE_SIZE,
	SessionReadWaitTimeout,
	SseKeepaliveInterval,
	SseMaxConnectionDuration,
	makeApiHandler,
} from "../src/Http/Router.ts"
import { SessionPreviewSource } from "../src/Http/SessionPreviewSource.ts"
import { serializeSessionEvent } from "../src/Http/SessionsHandlers.ts"
import type { DomainSessionEvent } from "../src/Http/SessionsHandlers.ts"
import { conversationName } from "@checkfu/harnesses/session-protocol"
import type { PreviewPacket } from "@checkfu/harnesses/session-protocol"
import { HarnessLimits } from "../src/HarnessCall.ts"
import { segmentKey } from "@checkfu/domain/Session/RunTurn.saga"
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

const testNotice = (message: string) =>
	new SessionErrorEvent({
		error: { type: "test_notice", message, retry_status: { type: "retrying" } },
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
					const update = (limit_micro_usd: number | null, resource = path) =>
						sendRequest(fetch, {
							method: "POST",
							path: resource + "/usage/limit",
							headers: AUTH_HEADERS,
							body: { limit_micro_usd },
						})
					for (const limit of [10_000, 0, 200_000]) {
						const saved = yield* update(limit)
						expect(saved.status).toBe(200)
						expect(yield* Effect.promise(() => saved.json())).toEqual({
							type: "session_model_spend_limit",
							session_id: created.id,
							limit_micro_usd: limit,
						})
						const current = yield* read(path)
						expect(yield* Effect.promise(() => current.json())).toMatchObject({
							id: created.id,
							model_spend_limit_micro_usd: limit,
							status: "idle",
							turn: 0,
						})
					}
					expect((yield* update(null)).status).toBe(200)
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
	it("runs the model, effort and system prompt chosen at create and reports them", async () => {
		const { layer, closeAll, requests } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 1, 1),
		)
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
						(yield* post(`/v1/sessions/${startedBody.id}/runtime`, {
							harness: "pi",
							model: "gpt-4o-mini",
						})).status,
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

describe("Session admission fences", () => {
	it("keeps a never-admitted reservation out of reads, archives, and listing pages", async () => {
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
					const activeRead = yield* call("GET", `/v1/sessions/${active.id}`)
					expect(activeRead.status).toBe(200)
					const admitted = (yield* Effect.promise(() => activeRead.json())) as {
						readonly agent: { readonly id: string }
					}
					expect((yield* call("POST", `/v1/sessions/${archived.id}/archive`)).status).toBe(200)
					const key = "fenced-reservation"
					const id = SessionId.make(
						yield* idempotentId(yield* Digest.Digest, "sess", ["create", "session", "id", key]),
					)
					const path = `/v1/sessions/${id}`
					const sessions = yield* Session
					const views = yield* SessionView
					const fence = yield* sessions.send(new FenceSessionAdmission({ session_id: id }))
					expect(fence.events.map((event) => event._tag)).toEqual(["session.admission_fenced"])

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
					for (const _attempt of [1, 2]) {
						expect((yield* call("POST", `${path}/archive`)).status).toBe(404)
						const create = yield* sendRequest(apiFetch, {
							method: "POST",
							path: "/v1/sessions",
							headers: { ...AUTH_HEADERS, "idempotency-key": key },
							body: { agent: admitted.agent.id, environment_id: active.environment_id },
						})
						expect(create.status).toBe(409)
					}
					const history = yield* views.list(Session.ref(id), { take: 10 })
					expect(history.entries).toEqual([])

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
				}).pipe(
					Effect.scoped,
					Effect.provide(
						Layer.succeed(SessionReadWaitTimeout, "50 millis").pipe(Layer.provideMerge(layer)),
					),
				),
			)
		} finally {
			await closeAll()
		}
	})
})

describe("Session event batching, interrupts, and SSE streaming", () => {
	it.each<{
		readonly name: string
		readonly notices?: number
		readonly previousRequests?: number
		readonly held?: boolean
		readonly closed?: "interrupt" | "end" | "idle"
		readonly finalized?: boolean
		readonly lookupFails?: boolean
		readonly deltas?: boolean
	}>([
		{ name: "98 unrelated events", notices: 98, previousRequests: 0, held: false },
		{ name: "99 unrelated events", notices: 99, previousRequests: 0, held: false },
		{ name: "100 unrelated events", notices: 100, previousRequests: 0, held: false },
		{ name: "a turn with many completed requests", notices: 0, previousRequests: 51, held: false },
		{
			name: "a start committed while resume history is held",
			notices: 0,
			previousRequests: 0,
			held: true,
		},
		{ name: "an interrupted request", closed: "interrupt" },
		{ name: "an ended request", closed: "end" },
		{ name: "a settled turn", closed: "idle" },
		{ name: "an interruption committed during the lookup", held: true, closed: "interrupt" },
		{ name: "the final message was already committed", finalized: true },
		{ name: "the lookup fails", lookupFails: true },
		{ name: "the client omits deltas", deltas: false },
	])(
		"orders preview and committed frames on reconnect after $name",
		async ({
			notices = 0,
			previousRequests = 0,
			held = false,
			closed,
			finalized = false,
			lookupFails = false,
			deltas = true,
		}) => {
			const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
				makeAssistantReply(model, null, "unused", 1, 1),
			)
			try {
				await Effect.runPromise(
					Effect.gen(function* () {
						const views = yield* SessionView
						const queue = yield* Queue.bounded<PreviewPacket>(16)
						const lookingUp = yield* Deferred.make<void>()
						const releaseHistory = yield* Deferred.make<void>()
						const liveStart = yield* Deferred.make<void>()
						const liveInterrupt = yield* Deferred.make<void>()
						const packetsReceived = yield* Deferred.make<void>()
						const shown = yield* Deferred.make<void>()
						const { fetch: apiFetch } = yield* makeApiHandler
						const session = yield* createIdleSession(apiFetch)
						const id = SessionId.make(session.id)
						const sessions = yield* Session
						const startId = (segment: number) => `${segmentKey(id, 1, segment)}:req:${segment}`
						const start = (segment: number) =>
							new SpanModelRequestStart({ model_request_start_id: startId(segment) })
						const end = (segment: number) =>
							new SpanModelRequestEnd({
								model_request_start_id: startId(segment),
								model_usage: { input_tokens: 0, output_tokens: 0 },
								is_error: false,
							})
						const segment = previousRequests + 1
						const draftId = modelEventId(id, 1, 1000, "agent.message")
						const message = new AgentMessage({
							content: [{ type: "text", text: "Fresh preview" }],
							preview_origin: { turn: 1, started_at: 1000 },
						})
						const notice = new SystemMessage({
							content: [{ type: "text", text: "Committed during preview recovery" }],
							processed_at: DateTime.makeUnsafe(100),
						})
						const interrupt = new UserInterrupt({ turn: 1, segment })
						const idle = new SessionStatusIdle({
							turn: 1,
							stop_reason: { type: "end_turn" },
							event_ids: encodeToolUseIds([]),
						})
						const append = (
							name: string,
							expectedVersion: number,
							events: ReadonlyArray<DomainSessionEvent>,
						) => sessions.import(id, events, { commandId: name, expectedVersion })
						const initial = yield* append("preview-resume-head", 1, [
							new SessionStatusRunning({ turn: 1 }),
							...Array.from({ length: previousRequests }, (_, index) => [
								start(index + 1),
								end(index + 1),
							]).flat(),
							...(held ? [] : [start(segment)]),
							...Array.from({ length: notices }, () => notice),
							...(closed === "interrupt" && !held ? [interrupt] : []),
							...(closed === "end" ? [end(segment)] : []),
							...(closed === "idle" ? [end(segment), idle] : []),
							...(finalized ? [message] : []),
						])
						yield* views.get(Session.ref(id), { atLeast: initial })
						const { cursor } = yield* views.snapshot(Session.ref(id))
						let subscriptions = 0
						const resumeQueries: Array<Parameters<typeof views.list>[1]> = []
						const { fetch: sseFetch } = yield* makeApiHandler.pipe(
							Effect.provideService(SessionView, {
								...views,
								list: (ref, options) => {
									if (options?.order !== "desc" || options.after !== cursor + 1) {
										return views.list(ref, options)
									}
									resumeQueries.push(options)
									if (lookupFails) {
										return Effect.die("preview lookup failed")
									}
									return held
										? Deferred.succeed(lookingUp, undefined).pipe(
												Effect.andThen(Deferred.await(releaseHistory)),
												Effect.andThen(views.list(ref, options)),
											)
										: views.list(ref, options)
								},
							}),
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
							headers: { ...AUTH_HEADERS, "last-event-id": String(cursor) },
						})
						expect(response.status).toBe(200)
						const read = yield* Effect.forkScoped(
							Effect.promise(() =>
								readSseUntil(response, (event) => {
									if (event.type === "span.model_request_start") {
										Deferred.doneUnsafe(liveStart, Effect.void)
									}
									if (event.type === "user.interrupt") {
										Deferred.doneUnsafe(liveInterrupt, Effect.void)
									}
									if (event.type === "event_delta") {
										Deferred.doneUnsafe(shown, Effect.void)
									}
									return event.type === "session.archived"
								}),
							),
						)
						let version = initial.version
						if (held) {
							yield* Deferred.await(lookingUp).pipe(Effect.timeout("5 seconds"))
							const started = yield* append("preview-resume-live-start", version, [start(segment)])
							version = started.version
							yield* Deferred.await(liveStart).pipe(Effect.timeout("5 seconds"))
							if (closed === "interrupt") {
								const stopped = yield* append("preview-resume-interrupt", version, [interrupt])
								version = stopped.version
								yield* Deferred.await(liveInterrupt).pipe(Effect.timeout("5 seconds"))
							}
						}
						yield* offerPreview(queue, { turn: 1, segment }, draftId, "Fresh preview")
						const expectedPreview = deltas && !lookupFails && closed === undefined && !finalized
						const settled = closed === undefined && !finalized ? [message, end(segment)] : [notice]
						if (held && !expectedPreview) {
							yield* Deferred.succeed(releaseHistory, undefined)
						}
						if (deltas) {
							yield* Deferred.await(packetsReceived).pipe(Effect.timeout("5 seconds"))
						}
						yield* Deferred.await(shown).pipe(
							Effect.timeoutOption(expectedPreview ? "2 seconds" : "50 millis"),
						)
						if (held && expectedPreview) {
							yield* Deferred.succeed(releaseHistory, undefined)
						}
						yield* append("preview-resume-final", version, [...settled, new SessionArchived({})])
						const frames = yield* Fiber.join(read).pipe(Effect.timeout("5 seconds"))
						expect(frames.map(({ event }) => event)).toEqual([
							...(held ? ["span.model_request_start"] : []),
							...(held && closed === "interrupt" ? ["user.interrupt"] : []),
							...(expectedPreview ? ["event_start", "event_delta"] : []),
							...settled.map(({ _tag }) => _tag),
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
						const committed = frames.filter(({ data }) => typeof data.seq === "number")
						expect(committed.map(({ id }) => Number(id))).toEqual(
							Array.from({ length: committed.length }, (_, index) => cursor + index + 1),
						)
						if (closed === undefined && !finalized) {
							expect(committed.find(({ event }) => event === "agent.message")?.data.id).toBe(
								draftId,
							)
						}
						expect(resumeQueries).toEqual(
							deltas ? [{ after: cursor + 1, take: 1, order: "desc" }] : [],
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

	it("opens the committed stream while the optional preview resume lookup is held", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "unused", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const views = yield* SessionView
					const waiting = yield* Deferred.make<void>()
					const { fetch: apiFetch } = yield* makeApiHandler.pipe(
						Effect.provideService(SessionView, {
							...views,
							list: (ref, options) =>
								options?.order === "desc"
									? Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Effect.never))
									: views.list(ref, options),
						}),
					)
					const session = yield* createIdleSession(apiFetch)
					const id = SessionId.make(session.id)
					const sessions = yield* Session
					const before = yield* sessions.import(id, [testNotice("Already seen")], {
						commandId: "preview-resume-seen",
						expectedVersion: 1,
					})
					yield* views.get(Session.ref(id), { atLeast: before })
					const resume = (yield* views.snapshot(Session.ref(id))).cursor
					expect(resume).toBeGreaterThan(0)
					const committed = yield* sessions.import(id, [testNotice("Committed while opening")], {
						commandId: "preview-resume-notice",
						expectedVersion: before.version,
					})
					yield* views.get(Session.ref(id), { atLeast: committed })
					const response = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${id}/events/stream?event_deltas%5B%5D=agent.message`,
						headers: { ...AUTH_HEADERS, "last-event-id": String(resume) },
					}).pipe(Effect.timeout("5 seconds"))
					expect(response.status).toBe(200)
					const body = response.body
					if (body === null) {
						throw new Error("Expected the response stream.")
					}
					const reader = yield* Effect.acquireRelease(
						Effect.sync(() => body.getReader()),
						(reader) => Effect.promise(() => reader.cancel()),
					)
					const received = yield* Effect.forkScoped(Effect.promise(() => reader.read()))
					yield* Deferred.await(waiting).pipe(Effect.timeout("5 seconds"))
					const chunk = yield* Fiber.join(received).pipe(Effect.timeout("5 seconds"))
					expect(new TextDecoder().decode(chunk.value)).toContain("Committed while opening")
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	}, 30_000)

	it.each([false, true])(
		"reconnects and orders previews across later requests; earlier request interrupted: %s",
		async (interrupted) => {
			const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
				makeAssistantReply(model, null, "unused", 1, 1),
			)
			try {
				await Effect.runPromise(
					Effect.gen(function* () {
						const queue = yield* Queue.bounded<PreviewPacket>(16)
						const arrived = yield* Deferred.make<void>()
						const reattached = yield* Deferred.make<void>()
						let connections = 0
						const { fetch: apiFetch } = yield* makeApiHandler.pipe(
							Effect.provideService(SessionPreviewSource, () => {
								const packets = Stream.fromQueue(queue).pipe(
									Stream.tap((packet) =>
										packet.offset === 1 && packet.request.turn === 2
											? Deferred.succeed(arrived, undefined)
											: Effect.void,
									),
								)
								connections += 1
								if (connections !== 1) {
									return Stream.fromEffect(Deferred.succeed(reattached, undefined)).pipe(
										Stream.drain,
										Stream.concat(packets),
									)
								}
								return Stream.concat(
									Stream.take(packets, 2),
									interrupted ? Stream.empty : Stream.die("preview connection dropped"),
								)
							}),
						)
						const session = yield* createIdleSession(apiFetch)
						const id = SessionId.make(session.id)
						const sessions = yield* Session
						const views = yield* SessionView
						const model_request_start_id = (turn: number, segment: number) =>
							`${segmentKey(id, turn, segment)}:req:${segment}`
						const start = (turn: number, segment: number) =>
							new SpanModelRequestStart({
								model_request_start_id: model_request_start_id(turn, segment),
							})
						const initial = yield* sessions.import(
							id,
							[
								new SessionStatusRunning({ turn: 1 }),
								...(interrupted ? [new UserInterrupt({ turn: 1, segment: 1 })] : []),
								start(1, 1),
							],
							{
								commandId: "preview-first-request",
								expectedVersion: 1,
							},
						)
						yield* views.get(Session.ref(id), { atLeast: initial })
						const prior = yield* views.snapshot(Session.ref(id))
						const response = yield* sendRequest(apiFetch, {
							method: "GET",
							path: `/v1/sessions/${id}/events/stream?event_deltas%5B%5D=agent.message`,
							headers: { ...AUTH_HEADERS, "last-event-id": String(prior.cursor) },
						})
						expect(response.status).toBe(200)
						const firstDraft = Promise.withResolvers<void>()
						const reader = yield* Effect.forkScoped(
							Effect.promise(() =>
								readSseUntil(response, (event) => {
									if (event.type === "event_delta" && event.event_id === "draft-one") {
										firstDraft.resolve()
									}
									return event.type === "session.archived"
								}),
							),
						)
						yield* offerPreview(queue, { turn: 1, segment: 1 }, "draft-one", "draft-one")
						if (!interrupted) {
							yield* Effect.promise(() => firstDraft.promise).pipe(Effect.timeout("10 seconds"))
						}
						yield* Deferred.await(reattached).pipe(Effect.timeout("10 seconds"))
						yield* offerPreview(
							queue,
							{ turn: 1, segment: 2 },
							"draft-continuation",
							"draft-continuation",
						)
						yield* offerPreview(
							queue,
							{ turn: 2, segment: 1 },
							"draft-next-turn",
							"draft-next-turn",
						)
						yield* Deferred.await(arrived).pipe(Effect.timeout("10 seconds"))
						const end = (turn: number, segment: number) =>
							new SpanModelRequestEnd({
								model_request_start_id: model_request_start_id(turn, segment),
								model_usage: { input_tokens: 0, output_tokens: 0 },
								is_error: true,
							})
						const idle = (turn: number, type: "requires_action" | "end_turn") =>
							new SessionStatusIdle({
								turn,
								stop_reason: { type },
								event_ids: encodeToolUseIds([]),
							})
						yield* sessions.import(
							id,
							[
								end(1, 1),
								idle(1, "requires_action"),
								new SessionStatusRunning({ turn: 1 }),
								start(1, 2),
								new UserInterrupt({ turn: 1, segment: 2 }),
								end(1, 2),
								idle(1, "end_turn"),
								new SessionStatusRunning({ turn: 2 }),
								start(2, 1),
								end(2, 1),
								idle(2, "end_turn"),
								new SessionArchived({}),
							],
							{ commandId: "preview-following-requests", expectedVersion: initial.version },
						)
						const frames = yield* Fiber.join(reader).pipe(Effect.timeout("10 seconds"))
						expect(connections).toBe(2)
						expect(frames.map(({ event }) => event)).toEqual([
							...(interrupted ? [] : ["event_start", "event_delta"]),
							"span.model_request_end",
							"session.status_idle",
							"session.status_running",
							"span.model_request_start",
							"event_start",
							"event_delta",
							"user.interrupt",
							"span.model_request_end",
							"session.status_idle",
							"session.status_running",
							"span.model_request_start",
							"event_start",
							"event_delta",
							"span.model_request_end",
							"session.status_idle",
							"session.archived",
						])
						expect(
							frames.filter(({ event }) => event === "event_delta").map(({ data }) => data),
						).toMatchObject([
							...(interrupted ? [] : [{ event_id: "draft-one" }]),
							{ event_id: "draft-continuation" },
							{ event_id: "draft-next-turn" },
						])
					}).pipe(Effect.scoped, Effect.provide(layer)),
				)
			} finally {
				await closeAll()
			}
		},
		30_000,
	)

	it("routes previews to each Session's pinned harness while streaming committed events", async () => {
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
					const pi = yield* createIdleSession(apiFetch)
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
						name: "Alternate previews",
						harness: "opencode",
						model: "anthropic/claude-sonnet-5-5",
					})
					const alternate = yield* create("/v1/sessions", {
						agent,
						environment_id: pi.environment_id,
					})
					const updated = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/agents/${agent}`,
						headers: AUTH_HEADERS,
						body: { harness: "pi" },
					})
					expect(updated.status).toBe(200)
					for (const id of [pi.id, alternate]) {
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
						[pi.id, "pi"],
						[alternate, "opencode"],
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
					const versions = yield* AgentVersionByNumberView
					const waiting = yield* Deferred.make<void>()
					const projected = yield* Deferred.make<void>()
					const subscribed = yield* Deferred.make<string>()
					let delayed = false
					const { fetch: apiFetch } = yield* makeApiHandler.pipe(
						Effect.provideService(AgentVersionByNumberView, {
							...versions,
							get: (key, options) => (delayed ? Effect.succeedNone : versions.get(key, options)),
							waitFor: (key, filter, options) =>
								delayed
									? Deferred.succeed(waiting, undefined).pipe(
											Effect.andThen(Deferred.await(projected)),
											Effect.andThen(versions.waitFor(key, filter, options)),
										)
									: versions.waitFor(key, filter, options),
						}),
						Effect.provideService(SessionPreviewSource, (id) => {
							Deferred.doneUnsafe(subscribed, Effect.succeed(id))
							return Stream.empty
						}),
					)
					const session = yield* createIdleSession(apiFetch)
					const id = SessionId.make(session.id)
					const sessions = yield* Session
					const views = yield* SessionView
					const committed = yield* sessions.import(id, [testNotice("Already committed")], {
						commandId: "preview-projection-notice",
						expectedVersion: 1,
					})
					yield* views.get(Session.ref(id), { atLeast: committed })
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
					const first = yield* Effect.promise(() => reader.read()).pipe(
						Effect.timeout("10 seconds"),
					)
					expect(first.done).toBe(false)
					expect(new TextDecoder().decode(first.value)).toContain("event: session.error")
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
					const sessions = yield* Session
					const views = yield* SessionView
					const notice = yield* sessions.import(id, [testNotice("Already committed")], {
						commandId: "preview-catchup-notice",
						expectedVersion: 1,
					})
					yield* views.get(Session.ref(id), { atLeast: notice })
					const catchup = yield* Deferred.make<void>()
					const release = yield* Deferred.make<void>()
					const subscribed = yield* Deferred.make<string>()
					const { fetch: sseFetch } = yield* makeApiHandler.pipe(
						Effect.provideService(SessionView, {
							...views,
							list: (ref, options) =>
								Deferred.succeed(catchup, undefined).pipe(
									Effect.andThen(Deferred.await(release)),
									Effect.andThen(views.list(ref, options)),
								),
						}),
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
						body: { harness: "pi", model: "gpt-4o-mini" },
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
					const history = yield* SessionView
					const sessionRef = Session.ref(SessionId.make(session.id))
					const recorded = () =>
						history
							.list(sessionRef, { take: 100 })
							.pipe(
								Effect.map(({ entries }) =>
									entries.flatMap(({ event }) =>
										event._tag === "user.message" ? event.content.map(({ text }) => text) : [],
									),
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
						error: { type: "payload_too_large", message: "Request body is too large." },
					})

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
					const real = yield* Session
					let failOnSend = Number.POSITIVE_INFINITY
					let sends = 0
					const flaky: typeof real = {
						...real,
						send: ((
							command: Parameters<typeof real.send>[0],
							options?: Parameters<typeof real.send>[1],
						) =>
							++sends === failOnSend
								? Effect.die(new Error("storage unavailable"))
								: real.send(command, options)) as typeof real.send,
					}
					const { fetch: apiFetch } = yield* makeApiHandler.pipe(
						Effect.provideService(Session, flaky),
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
					preparations.push({ ok: true, environment_config: null })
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

	it("keeps granted credentials when an older workspace omits them from its reply", async () => {
		const prompts: Array<string> = []
		const { layer, closeAll, preparations } = makePiDurableTestLayer(async (model, context) => {
			prompts.push(extractSystemText(context))
			return makeAssistantReply(model, null, "ok", 1, 1)
		})
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const client = yield* makeApiTestClient(apiFetch)
					const agent = yield* client.agents.create({
						headers: {},
						payload: { name: "Deploy agent", model: "gpt-4o-mini" },
					})
					const environment = yield* client.environments.create({
						headers: {},
						payload: { name: "Deploy environment" },
					})
					const vault = yield* client.vaults.create({
						headers: {},
						payload: { display_name: "Release" },
					})
					const credential = yield* client.vaults.createCredential({
						headers: {},
						params: { vault_id: vault.id },
						payload: {
							auth: {
								type: "static_secret",
								token: Redacted.make("test-release-token"),
								scope: { match: "prefix", targets: ["https://api.github.com/"] },
								send: { type: "header", name: "Authorization", value: "Bearer {token}" },
							},
						},
					})
					const session = yield* client.sessions.create({
						headers: {},
						payload: {
							agent: agent.id,
							environment_id: environment.id,
							vault_ids: [vault.id],
							machine_credentials: [{ credential_id: credential.id, env: "GH_TOKEN" }],
						},
					})

					preparations.push({ ok: true, environment_config: null })
					yield* sendAndSettle(apiFetch, session.id, ["Check the release."], 1)
					expect(prompts).toHaveLength(1)
					expect(prompts[0]).toContain("https://api.github.com/")
					expect(prompts[0]).toContain("$GH_TOKEN")
					expect(prompts[0]).not.toContain("test-release-token")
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
							data: ReadonlyArray<{ type: string; stop_reason?: { type: string } }>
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
					expect(events.at(-1)?.stop_reason).toEqual({ type: "end_turn" })
					expect(aborted).toBe(1)
					expect(workspaceCalls).toContain(`interrupt ${interrupted.id} 1`)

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
					const queuedRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${session.id}/events`,
						headers: AUTH_HEADERS,
						body: { events: Array.from({ length: 7 }, (_, n) => message(`queued-${n}`)) },
					})
					expect(queuedRes.status).toBe(200)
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
		const listCalls: Array<{ after?: number; take?: number; returned?: number }> = []
		const eventsCalls: Array<{ readonly after?: number }> = []

		const { layer: baseLayer, closeAll } = makePiDurableTestLayer(async (model, context) =>
			makeAssistantReply(model, null, `Reply ${extractLastUserText(context)}`, 4, 2),
		)
		const spySessionViewLayer = Layer.effect(
			SessionView,
			Effect.map(SessionView, (originalViews) => ({
				...originalViews,
				list: (ref, opts) => {
					const call: (typeof listCalls)[number] = {
						...(opts?.after === undefined ? {} : { after: opts.after }),
						...(opts?.take === undefined ? {} : { take: opts.take }),
					}
					listCalls.push(call)
					return originalViews
						.list(ref, opts)
						.pipe(Effect.tap((page) => Effect.sync(() => (call.returned = page.entries.length))))
				},
				events: (ref, opts) => {
					eventsCalls.push(opts?.after === undefined ? {} : { after: opts.after })
					return originalViews.events(ref, opts)
				},
			})),
		)
		const spiedLayer = spySessionViewLayer.pipe(Layer.provideMerge(baseLayer))

		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const createAgent = yield* CreateAgentDecision
					const agentViews = yield* AgentView
					const sessions = yield* Session
					const sessionViews = yield* SessionView

					const spaceReceipt = yield* createAgent.send(
						new CreateAgent({
							harness: "pi",
							mcp_servers: NO_MCP_SERVERS,
							tools: NO_AGENT_TOOLS,
							agent_id: AgentId.make("team A"),
							version_id: AgentVersionId.make("teamA_v1"),
							name: "Space Team",
							model: { id: "gpt-4o-mini" },
							system: null,
							description: null,
						}),
					)
					const literalReceipt = yield* createAgent.send(
						new CreateAgent({
							harness: "pi",
							mcp_servers: NO_MCP_SERVERS,
							tools: NO_AGENT_TOOLS,
							agent_id: AgentId.make("team%20A"),
							version_id: AgentVersionId.make("teamPct20A_v1"),
							name: "Literal Percent Team",
							model: { id: "gpt-4o-mini" },
							system: null,
							description: null,
						}),
					)
					const spaceCommit = spaceReceipt.commits.find((c) => c.stream === "Agent/team A")
					if (spaceCommit !== undefined) {
						yield* agentViews.get(Agent.ref(AgentId.make("team A")), { atLeast: spaceCommit })
					}
					const literalCommit = literalReceipt.commits.find((c) => c.stream === "Agent/team%20A")
					if (literalCommit !== undefined) {
						yield* agentViews.get(Agent.ref(AgentId.make("team%20A")), { atLeast: literalCommit })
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
					let lastReceipt: { readonly stream: string; readonly version: number } | undefined
					for (let i = 1; i <= extraErrors; i++) {
						lastReceipt = yield* sessions.import(sessionId, [testNotice(`Event ${i}`)], {
							commandId: `test-notice-${i}`,
							expectedVersion: lastReceipt?.version ?? 1,
						})
					}
					if (lastReceipt !== undefined) {
						yield* sessionViews.get(Session.ref(sessionId), { atLeast: lastReceipt })
					}

					listCalls.length = 0
					eventsCalls.length = 0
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
						Effect.repeat({ until: () => eventsCalls.length > 0 }),
						Effect.timeout("5 seconds"),
					)
					yield* sessions.import(sessionId, [testNotice("Live after catchup")], {
						commandId: "test-notice-live",
						expectedVersion: lastReceipt?.version ?? 1,
					})

					const allFrames = yield* Effect.promise(() => readerPromise)

					const expectedTotal = extraErrors + 1
					expect(allFrames.length).toBe(expectedTotal)
					for (let i = 0; i < allFrames.length; i++) {
						expect(allFrames[i]?.id).toBe(String(i + 1))
					}

					expect(listCalls.length).toBeGreaterThanOrEqual(2)
					for (const call of listCalls) {
						expect(call.take).toBeLessThanOrEqual(SSE_CATCHUP_PAGE_SIZE)
					}
					expect(eventsCalls).toEqual([{ after: extraErrors }])

					expect(listCalls.at(-1)).toMatchObject({ after: extraErrors, returned: 0 })
				}).pipe(Effect.scoped, Effect.provide(spiedLayer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("sends SSE keepalive comments while idle and ends the stream once the session is archived", async () => {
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
						Layer.succeed(SseKeepaliveInterval, "20 millis").pipe(Layer.provideMerge(layer)),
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

	it("distinguishes lagging sessions from missing sessions across get, events, and SSE stream", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const realSessionViews = yield* SessionView
					const realSessions = yield* Session
					let aggregateUnavailable = false
					let lagMode: "off" | "timeout" | "recover" = "off"
					let waitCalls = 0
					let snapshotLagged = false
					const laggingSessionViews = {
						...realSessionViews,
						get: (
							ref: Parameters<typeof realSessionViews.get>[0],
							options?: Parameters<typeof realSessionViews.get>[1],
						) => {
							if (lagMode === "off") {
								return realSessionViews.get(ref, options)
							}
							return options?.atLeast === undefined
								? Effect.succeedNone
								: Effect.fail(new Domain.WaitTimeout({ view: "SessionView", key: ref.id }))
						},

						snapshot: (
							ref: Parameters<typeof realSessionViews.snapshot>[0],
							options?: Parameters<typeof realSessionViews.snapshot>[1],
						) => {
							const lagging = lagMode === "timeout" || (lagMode === "recover" && !snapshotLagged)
							snapshotLagged = lagMode === "recover" && lagging
							return realSessionViews
								.snapshot(ref, options)
								.pipe(Effect.map((real) => (lagging ? { ...real, state: null, cursor: 0 } : real)))
						},
						waitFor: (
							ref: Parameters<typeof realSessionViews.waitFor>[0],
							filter: Parameters<typeof realSessionViews.waitFor>[1],
							options: Parameters<typeof realSessionViews.waitFor>[2],
						) => {
							waitCalls += 1
							if (lagMode === "timeout") {
								return Effect.fail(
									new Domain.WaitTimeout({
										view: "SessionView",
										key: ref.id,
									}),
								)
							}
							return realSessionViews.waitFor(ref, filter, options)
						},
					} as unknown as typeof realSessionViews

					const { fetch: apiFetch } = yield* makeApiHandler.pipe(
						Effect.provideService(SessionView, laggingSessionViews),
						Effect.provideService(Session, {
							...realSessions,
							get: (target) =>
								aggregateUnavailable
									? Effect.die(new Error("Session host is unavailable."))
									: realSessions.get(target),
						}),
					)
					const session = yield* createIdleSession(apiFetch)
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
					yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${session.id}/events`,
						headers: AUTH_HEADERS,
						body: {
							events: [{ type: "user.message", content: [{ type: "text", text: "hello" }] }],
						},
					})

					lagMode = "timeout"
					for (const path of [
						`/v1/sessions/${session.id}`,
						`/v1/sessions/${session.id}/events`,
						`/v1/sessions/${session.id}/events/stream`,
					]) {
						const res = yield* sendRequest(apiFetch, {
							method: "GET",
							path,
							headers: AUTH_HEADERS,
						})
						expect(res.status).toBe(503)
						expect(yield* Effect.promise(() => res.json())).toMatchObject({
							type: "error",
							error: { type: "service_unavailable" },
						})
					}
					expect(waitCalls).toBe(3)
					const admitted = yield* Effect.forEach(
						[[], ["one"], ["first", "second"]],
						(messages, index) =>
							Effect.gen(function* () {
								const key = `lagging-retry-${index}`
								const first = yield* keyedCreate(key, messages)
								expect(first.status).toBe(503)
								expect(first.headers.get("x-should-retry")).toBe("true")
								const conflict = yield* keyedCreate(key, messages, "Different title")
								expect(conflict.status).toBe(409)
								const differentCommand = yield* keyedCreate(key, [...messages, "extra"])
								expect(differentCommand.status).toBe(409)
								const retried = yield* keyedCreate(key, messages)
								expect(retried.status).toBe(503)
								expect(retried.headers.get("x-should-retry")).toBe("true")
								return { key, messages }
							}),
					)
					aggregateUnavailable = true
					const unavailable = yield* keyedCreate("lagging-retry-0", [])
					expect(unavailable.status).toBe(503)
					expect(yield* Effect.promise(() => unavailable.json())).toMatchObject({
						error: {
							type: "service_unavailable",
							message: expect.stringContaining("creation receipt"),
						},
					})
					aggregateUnavailable = false
					const missingRes = yield* sendRequest(apiFetch, {
						method: "GET",
						path: "/v1/sessions/sess_does_not_exist_404",
						headers: AUTH_HEADERS,
					})
					expect(missingRes.status).toBe(404)
					expect(waitCalls).toBe(3)

					lagMode = "recover"
					const getRes = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${session.id}`,
						headers: AUTH_HEADERS,
					})
					expect(getRes.status).toBe(200)
					expect(yield* Effect.promise(() => getRes.json())).toMatchObject({ id: session.id })

					const listRes = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${session.id}/events`,
						headers: AUTH_HEADERS,
					})
					expect(listRes.status).toBe(200)

					const streamRes = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${session.id}/events/stream`,
						headers: AUTH_HEADERS,
					})
					expect(streamRes.status).toBe(200)
					const sseText = yield* Effect.promise(() => streamRes.text())
					expect(sseText).toContain("event: user.message")
					expect(waitCalls).toBe(6)

					lagMode = "off"
					for (const { key, messages } of admitted) {
						const replayed = yield* keyedCreate(key, messages)
						expect(replayed.status).toBe(201)
						const { id } = (yield* Effect.promise(() => replayed.json())) as { id: string }
						const recovered = yield* sendRequest(apiFetch, {
							method: "GET",
							path: `/v1/sessions/${id}`,
							headers: AUTH_HEADERS,
						})
						expect(recovered.status).toBe(200)
						expect(yield* Effect.promise(() => recovered.json())).toMatchObject({
							id,
							title: "Keyed",
						})
						expect((yield* keyedCreate(key, messages, "Different title")).status).toBe(409)
						const listed = yield* sendRequest(apiFetch, {
							method: "GET",
							path: `/v1/sessions/${id}/events`,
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
				}).pipe(
					Effect.scoped,
					Effect.provide(
						Layer.mergeAll(
							Layer.succeed(SessionReadWaitTimeout, "50 millis"),
							Layer.succeed(SseMaxConnectionDuration, "400 millis"),
						).pipe(Layer.provideMerge(layer)),
					),
				),
			)
		} finally {
			await closeAll()
		}
	})

	it("atomically rejects session creation on concurrent archive or delete even when the version view lags", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const agents = yield* Agent
					const environments = yield* Environment
					const realAdmit = yield* AdmitSessionDecision
					const realVersionsByNumber = yield* AgentVersionByNumberView
					const realSessionViews = yield* SessionView

					let beforeAdmit: (() => Effect.Effect<void>) | null = null
					let alwaysLagVersions = false
					const racingAdmit = {
						...realAdmit,
						send: (
							command: Parameters<typeof realAdmit.send>[0],
							options?: Parameters<typeof realAdmit.send>[1],
						) =>
							Effect.gen(function* () {
								const action = beforeAdmit
								beforeAdmit = null
								if (action !== null) {
									yield* action()
								}
								return yield* realAdmit.send(command, options)
							}),
					} as unknown as typeof realAdmit

					const laggingVersionsByNumber = {
						...realVersionsByNumber,
						get: (
							key: Parameters<typeof realVersionsByNumber.get>[0],
							options?: Parameters<typeof realVersionsByNumber.get>[1],
						) => (alwaysLagVersions ? Effect.succeedNone : realVersionsByNumber.get(key, options)),
						waitFor: (
							key: Parameters<typeof realVersionsByNumber.waitFor>[0],
							filter: Parameters<typeof realVersionsByNumber.waitFor>[1],
							options: Parameters<typeof realVersionsByNumber.waitFor>[2],
						) =>
							alwaysLagVersions
								? Effect.fail(
										new Domain.WaitTimeout({
											view: "AgentVersionByNumberView",
											key: String(key),
										}),
									)
								: realVersionsByNumber.waitFor(key, filter, options),
					} as unknown as typeof realVersionsByNumber

					const { fetch: apiFetch } = yield* makeApiHandler.pipe(
						Effect.provideService(AdmitSessionDecision, racingAdmit),
						Effect.provideService(AgentVersionByNumberView, laggingVersionsByNumber),
					)

					const createAgentRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/agents",
						headers: AUTH_HEADERS,
						body: { name: "Race Agent", model: "gpt-4o-mini" },
					})
					const agent = (yield* Effect.promise(() => createAgentRes.json())) as { id: string }

					const createEnvRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/environments",
						headers: AUTH_HEADERS,
						body: { name: "Race Env" },
					})
					const env = (yield* Effect.promise(() => createEnvRes.json())) as { id: string }

					alwaysLagVersions = true
					beforeAdmit = () =>
						environments
							.send(new DeleteEnvironment({ environment_id: EnvironmentId.make(env.id) }))
							.pipe(Effect.asVoid, Effect.orDie)
					const envDeletedRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/sessions",
						headers: AUTH_HEADERS,
						body: { agent: agent.id, environment_id: env.id },
					})
					expect(envDeletedRes.status).toBe(404)

					alwaysLagVersions = false
					const createEnv2Res = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/environments",
						headers: AUTH_HEADERS,
						body: { name: "Race Env 2" },
					})
					const env2 = (yield* Effect.promise(() => createEnv2Res.json())) as { id: string }

					alwaysLagVersions = true
					const pendingValidRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/sessions",
						headers: AUTH_HEADERS,
						body: { agent: agent.id, environment_id: env2.id },
					})
					expect(pendingValidRes.status).toBe(503)
					expect(pendingValidRes.headers.get("x-should-retry")).toBe("true")

					beforeAdmit = () =>
						agents
							.send(new ArchiveAgent({ agent_id: AgentId.make(agent.id) }))
							.pipe(Effect.asVoid, Effect.orDie)
					const agentArchivedRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/sessions",
						headers: AUTH_HEADERS,
						body: { agent: agent.id, environment_id: env2.id },
					})
					expect(agentArchivedRes.status).toBe(409)

					expect(yield* realSessionViews.get(Session.ref(SessionId.make("sess_none")))).toEqual(
						Option.none(),
					)
				}).pipe(
					Effect.scoped,
					Effect.provide(
						Layer.succeed(AgentVersionWaitTimeout, "50 millis").pipe(Layer.provideMerge(layer)),
					),
				),
			)
		} finally {
			await closeAll()
		}
	})

	it("checks readiness for the pinned version after admission and asks for a retry until that version projects", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const updateAgent = yield* UpdateAgentDecision
					const realAdmit = yield* AdmitSessionDecision
					const realVersionsByNumber = yield* AgentVersionByNumberView
					const realSessionViews = yield* SessionView
					let raceUpdateFrom: number | null = null
					let lagVersion2Mode: "off" | "timeout" | "recover" = "off"
					let version2Waits = 0

					const updateTo = (agentId: string, from: number) =>
						updateAgent.send(
							new UpdateAgent({
								agent_id: AgentId.make(agentId),
								expected_version: from,
								next_version_id: AgentVersionId.make(`aver_race_v${from + 1}`),
								configuration: {
									harness: "pi",
									metadata: "{}",
									mcp_servers: NO_MCP_SERVERS,
									tools: NO_AGENT_TOOLS,
									name: `Agent v${from + 1}`,
									model: { id: "gpt-4o-mini" },
									system: "Updated system",
									description: null,
								},
							}),
						)

					const racingAdmit = {
						...realAdmit,
						send: (
							command: Parameters<typeof realAdmit.send>[0],
							options?: Parameters<typeof realAdmit.send>[1],
						) =>
							Effect.gen(function* () {
								if (raceUpdateFrom !== null) {
									const from = raceUpdateFrom
									raceUpdateFrom = null
									yield* updateTo(command.agent_id, from)
								}
								return yield* realAdmit.send(command, options)
							}),
					} as unknown as typeof realAdmit

					const racingVersionsByNumber = {
						...realVersionsByNumber,
						get: (
							key: Parameters<typeof realVersionsByNumber.get>[0],
							options?: Parameters<typeof realVersionsByNumber.get>[1],
						) =>
							lagVersion2Mode !== "off" && String(key).endsWith("@2")
								? Effect.succeedNone
								: realVersionsByNumber.get(key, options),
						waitFor: (
							key: Parameters<typeof realVersionsByNumber.waitFor>[0],
							filter: Parameters<typeof realVersionsByNumber.waitFor>[1],
							options: Parameters<typeof realVersionsByNumber.waitFor>[2],
						) => {
							if (String(key).endsWith("@2")) {
								version2Waits += 1
								if (lagVersion2Mode === "timeout") {
									return Effect.fail(
										new Domain.WaitTimeout({
											view: "AgentVersionByNumberView",
											key: String(key),
										}),
									)
								}
							}
							return realVersionsByNumber.waitFor(key, filter, options)
						},
					} as unknown as typeof realVersionsByNumber

					const { fetch: apiFetch } = yield* makeApiHandler.pipe(
						Effect.provideService(AdmitSessionDecision, racingAdmit),
						Effect.provideService(AgentVersionByNumberView, racingVersionsByNumber),
					)
					const agentRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/agents",
						headers: AUTH_HEADERS,
						body: { name: "Agent v1", model: "gpt-4o-mini" },
					})
					const agent = (yield* Effect.promise(() => agentRes.json())) as { id: string }

					const envRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/environments",
						headers: AUTH_HEADERS,
						body: { name: "Env" },
					})
					const env = (yield* Effect.promise(() => envRes.json())) as { id: string }

					yield* updateTo(agent.id, 1)
					lagVersion2Mode = "timeout"
					const pendingRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/sessions",
						headers: AUTH_HEADERS,
						body: { agent: agent.id, environment_id: env.id },
					})
					expect(pendingRes.status).toBe(503)
					expect(pendingRes.headers.get("x-should-retry")).toBe("true")
					expect(version2Waits).toBe(1)
					const unreadable = (yield* Effect.promise(() => pendingRes.json())) as {
						error: { message: string }
					}
					const pendingBody = {
						id: /^Session (\S+) is not readable yet\./u.exec(unreadable.error.message)?.[1] ?? "",
					}

					const pendingSessionId = SessionId.make(pendingBody.id)
					const projectedSession = yield* realSessionViews.waitFor(
						Session.ref(pendingSessionId),
						{ id: pendingSessionId },
						{ timeout: "1 second" },
					)
					expect(projectedSession?.agent_version).toBe(2)

					const stillPendingPoll = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${pendingBody.id}`,
						headers: AUTH_HEADERS,
					})
					expect(stillPendingPoll.status).toBe(503)
					expect(version2Waits).toBe(2)

					lagVersion2Mode = "recover"
					const recoveredPoll = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${pendingBody.id}`,
						headers: AUTH_HEADERS,
					})
					expect(recoveredPoll.status).toBe(200)
					expect(yield* Effect.promise(() => recoveredPoll.json())).toMatchObject({
						id: pendingBody.id,
						agent: { id: agent.id, version: 2 },
					})

					lagVersion2Mode = "recover"
					const readyRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/sessions",
						headers: AUTH_HEADERS,
						body: { agent: agent.id, environment_id: env.id },
					})
					expect(readyRes.status).toBe(201)
					expect(yield* Effect.promise(() => readyRes.json())).toMatchObject({
						agent: { id: agent.id, version: 2 },
					})

					raceUpdateFrom = 2
					const plannedRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/sessions",
						headers: AUTH_HEADERS,
						body: { agent: agent.id, environment_id: env.id },
					})
					expect(plannedRes.status).toBe(201)
					expect(yield* Effect.promise(() => plannedRes.json())).toMatchObject({
						agent: { id: agent.id, version: 2 },
					})
				}).pipe(
					Effect.scoped,
					Effect.provide(
						Layer.mergeAll(
							Layer.succeed(AgentVersionWaitTimeout, "50 millis"),
							Layer.succeed(SessionReadWaitTimeout, "50 millis"),
						).pipe(Layer.provideMerge(layer)),
					),
				),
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
					const real = yield* Session
					let dropReceiptOnSend = Number.POSITIVE_INFINITY
					let sends = 0
					const dropAfterCommit: typeof real = {
						...real,
						send: ((
							command: Parameters<typeof real.send>[0],
							options?: Parameters<typeof real.send>[1],
						) => {
							const sendNumber = ++sends
							if (sendNumber === dropReceiptOnSend) {
								return real
									.send(command, options)
									.pipe(Effect.andThen(Effect.die(new Error("receipt lost after commit"))))
							}
							return real.send(command, options)
						}) as typeof real.send,
					}
					const { fetch: apiFetch } = yield* makeApiHandler.pipe(
						Effect.provideService(Session, dropAfterCommit),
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
								content: [{ type: "text", text: "msg-a1" }],
							},
							{
								id: suffixRetryBody.data[0]?.id,
								processed_at: null,
								type: "user.message",
								turn: 2,
								queued: evtA2Queued,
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
					dropReceiptOnSend = sends + 3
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
								content: [{ type: "text", text: "msg-b1" }],
							},
							{
								id: expect.stringContaining(`sevt_${sessB.id}_input_`),
								processed_at: null,
								type: "user.message",
								turn: 2,
								queued: expect.any(Boolean),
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
					dropReceiptOnSend = sends + 3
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
					const corruptReceiptSession: typeof real = {
						...real,
						send: ((
							command: Parameters<typeof real.send>[0],
							options?: Parameters<typeof real.send>[1],
						) => {
							if (failWithSchemaErrorOnce) {
								failWithSchemaErrorOnce = false
								return real.send(command, options).pipe(Effect.andThen(Effect.die(schemaFailure)))
							}
							return real.send(command, options)
						}) as typeof real.send,
					}
					const { fetch: corruptFetch } = yield* makeApiHandler.pipe(
						Effect.provideService(Session, corruptReceiptSession),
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

	it("enforces ResourceId length limits on AdmitSession command inputs matching SessionCreated", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const overLimit = "a".repeat(257)
					const atLimitAgent = AgentId.make("a".repeat(256))
					const atLimitEnv = EnvironmentId.make("e".repeat(256))

					const badAgent = yield* Effect.result(
						Schema.decodeEffect(AdmitSession)({
							_tag: "AdmitSession",
							session_id: "sess_1",
							agent_id: overLimit,
							agent_version: null,
							environment_id: "env_1",
							title: null,
							mcp_server_credentials: "[]",
							resources: [],
							vault_ids: [],
							metadata: "{}",
						}),
					)
					expect(badAgent._tag).toBe("Failure")

					const badEnv = yield* Effect.result(
						Schema.decodeEffect(AdmitSession)({
							_tag: "AdmitSession",
							session_id: "sess_1",
							agent_id: "agent_1",
							agent_version: null,
							environment_id: overLimit,
							title: null,
							mcp_server_credentials: "[]",
							resources: [],
							vault_ids: [],
							metadata: "{}",
						}),
					)
					expect(badEnv._tag).toBe("Failure")

					expect(
						() =>
							new AdmitSession({
								session_id: SessionId.make("sess_1"),
								agent_id: AgentId.make(overLimit),
								agent_version: null,
								environment_id: EnvironmentId.make("env_1"),
								title: null,
								mcp_server_credentials: "[]",
							}),
					).toThrow(/Schema validation failed/)

					expect(
						() =>
							new AdmitSession({
								session_id: SessionId.make("sess_1"),
								agent_id: AgentId.make("agent_1"),
								agent_version: null,
								environment_id: EnvironmentId.make(overLimit),
								title: null,
								mcp_server_credentials: "[]",
							}),
					).toThrow(/Schema validation failed/)

					const createAgent = yield* CreateAgentDecision
					yield* createAgent.send(
						new CreateAgent({
							harness: "pi",
							mcp_servers: NO_MCP_SERVERS,
							tools: NO_AGENT_TOOLS,
							agent_id: atLimitAgent,
							version_id: AgentVersionId.make("aver_max_1"),
							name: "Max Len Agent",
							model: { id: "gpt-4o-mini" },
							system: null,
							description: null,
						}),
					)
					const environments = yield* Environment
					const { CreateEnvironment } = yield* Effect.promise(
						() => import("@checkfu/domain/Environment/CreateEnvironment.command"),
					)
					yield* environments.send(
						new CreateEnvironment({
							environment_id: atLimitEnv,
							name: "Max Len Env",
							description: null,
							config: { type: "cloud", networking: { type: "unrestricted" } },
						}),
					)
					const admitSession = yield* AdmitSessionDecision
					const receipt = yield* admitSession.send(
						new AdmitSession({
							session_id: SessionId.make("sess_max_len"),
							agent_id: atLimitAgent,
							agent_version: null,
							environment_id: atLimitEnv,
							title: null,
							mcp_server_credentials: "[]",
						}),
					)
					expect(receipt.reply.agent_version).toBe(1)
				}).pipe(Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("shares completed turn lookups within a REST page and an SSE connection", async () => {
		const secondStarted = Promise.withResolvers<void>()
		const releaseSecond = Promise.withResolvers<void>()
		const { layer, closeAll } = makePiDurableTestLayer(async (model, context, signal) => {
			if (extractLastUserText(context) === "second turn") {
				secondStarted.resolve()
				await Promise.race([
					releaseSecond.promise,
					new Promise<void>((resolve) => {
						if (signal?.aborted) {
							resolve()
						} else {
							signal?.addEventListener("abort", () => resolve(), { once: true })
						}
					}),
				])
			}
			const reply = makeAssistantReply(model, null, "ok", 1, 1)
			return signal?.aborted ? { ...reply, stopReason: "aborted" } : reply
		})
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const completions = yield* SessionTurnCompletion
					const counts = new Map<string, number>()
					const first = DateTime.makeUnsafe("2026-01-01T12:01:00Z")
					const second = DateTime.makeUnsafe("2026-01-01T12:02:00Z")
					const missedLiveTurn = yield* Deferred.make<void>()
					let missingKey: string | undefined
					let failFirst = false
					const { fetch: apiFetch } = yield* makeApiHandler.pipe(
						Effect.provideService(SessionTurnCompletion, {
							...completions,
							get: (key) =>
								Effect.gen(function* () {
									const count = (counts.get(key) ?? 0) + 1
									counts.set(key, count)
									yield* Effect.sleep("1 millis")
									if (count === 1 && failFirst) {
										return yield* Effect.die(new Error("Completion lookup unavailable"))
									}
									if (count === 1 && key === missingKey) {
										if (key.endsWith(":2")) {
											yield* Deferred.succeed(missedLiveTurn, undefined)
										}
										return Option.none()
									}
									return Option.some(key.endsWith(":1") ? first : second)
								}),
						}),
					)
					const existing = yield* createIdleSession(apiFetch)
					const existingResponse = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${existing.id}`,
						headers: AUTH_HEADERS,
					})
					const { agent } = yield* Schema.decodeUnknownEffect(
						Schema.Struct({ agent: Schema.Struct({ id: Schema.String }) }),
					)(yield* Effect.promise(() => existingResponse.json()))
					const session = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/sessions",
						headers: AUTH_HEADERS,
						body: {
							agent: agent.id,
							environment_id: existing.environment_id,
							initial_events: asInitialEvents(
								Array.from(
									{ length: MAX_SESSION_INITIAL_EVENTS },
									(_, index) => `initial-${index}`,
								),
							),
						},
					})
					expect(session.status).toBe(201)
					const { id } = yield* Schema.decodeUnknownEffect(Schema.Struct({ id: Schema.String }))(
						yield* Effect.promise(() => session.json()),
					)
					const path = `/v1/sessions/${id}/events`
					const key1 = sessionTurnKey(id, 1)
					const key2 = sessionTurnKey(id, 2)
					const open = (after?: number) =>
						sendRequest(apiFetch, {
							method: "GET",
							path: after === undefined ? `${path}/stream` : `${path}/stream?after=${after}`,
							headers: AUTH_HEADERS,
						})
					const read = (response: Response, through: number) =>
						Effect.promise(() =>
							readSseUntil(
								response,
								(event) => event.type === "session.status_idle" && event.turn === through,
							),
						)
					const initial = yield* read(yield* open(), 1)
					const head = initial.at(-1)?.data.seq
					if (typeof head !== "number") {
						return yield* Effect.die(new Error("The first turn has no last event sequence"))
					}
					counts.clear()
					missingKey = key2
					const live = yield* open(head)
					const reading = yield* Effect.forkChild(read(live, 2), { startImmediately: true })
					const sent = yield* sendRequest(apiFetch, {
						method: "POST",
						path,
						headers: AUTH_HEADERS,
						body: {
							events: [{ type: "user.message", content: [{ type: "text", text: "second turn" }] }],
						},
					})
					expect(sent.status).toBe(200)
					yield* Effect.promise(() => secondStarted.promise)
					yield* Deferred.await(missedLiveTurn)
					const interrupted = yield* sendRequest(apiFetch, {
						method: "POST",
						path,
						headers: AUTH_HEADERS,
						body: { events: [{ type: "user.interrupt" }] },
					})
					expect(interrupted.status).toBe(200)
					releaseSecond.resolve()
					const liveEvents = yield* Fiber.join(reading)
					expect(
						liveEvents.flatMap(({ data }) =>
							data.type === "user.message" || data.type === "user.interrupt"
								? [[data.type, data.processed_at]]
								: [],
						),
					).toEqual([
						["user.message", null],
						["user.interrupt", DateTime.formatIso(second)],
					])
					expect(counts.get(key2)).toBe(2)
					missingKey = undefined

					const page = (query: string) =>
						sendRequest(apiFetch, {
							method: "GET",
							path: `${path}?${query}`,
							headers: AUTH_HEADERS,
						})
					counts.clear()
					failFirst = true
					expect((yield* page("limit=100&types=user.message")).status).toBe(500)
					failFirst = false
					counts.clear()
					const decodePage = Schema.decodeUnknownEffect(
						Schema.Struct({
							data: Schema.Array(
								Schema.Struct({
									id: Schema.String,
									seq: Schema.Int,
									processed_at: Schema.NullOr(Schema.String),
								}),
							),
							next_page: Schema.NullOr(Schema.String),
						}),
					)
					const listed = yield* page("limit=50&types=user.message")
					const one = yield* decodePage(yield* Effect.promise(() => listed.json()))
					expect(one.data).toHaveLength(MAX_SESSION_INITIAL_EVENTS)
					expect(one.data.map((event) => event.processed_at)).toEqual(
						Array.from({ length: MAX_SESSION_INITIAL_EVENTS }, () => DateTime.formatIso(first)),
					)
					expect([...counts]).toEqual([[key1, 1]])
					const next = yield* page(`limit=50&types=user.message&page=${one.next_page}`)
					const two = yield* decodePage(yield* Effect.promise(() => next.json()))
					expect(two.data.map((event) => event.processed_at)).toEqual([DateTime.formatIso(second)])
					expect([...counts]).toEqual([
						[key1, 1],
						[key2, 1],
					])

					const filtered = (parameters: Record<string, string>) =>
						Effect.gen(function* () {
							const response = yield* page(new URLSearchParams(parameters).toString())
							expect(response.status).toBe(200)
							return yield* decodePage(yield* Effect.promise(() => response.json()))
						})
					const expectedReverse = one.data.toReversed().map((event) => event.seq)
					const time1 = DateTime.formatIso(first)
					const time2 = DateTime.formatIso(second)
					const timeFilter = {
						"types[]": "user.message",
						"created_at[gte]": time1,
						"created_at[lte]": time1,
						order: "desc",
						limit: "2",
					}
					const filteredFirst = yield* filtered(timeFilter)
					expect(filteredFirst.data.map((event) => event.seq)).toEqual(expectedReverse.slice(0, 1))
					expect(filteredFirst.next_page).not.toBeNull()
					const filteredSecond = yield* filtered({ ...timeFilter, page: filteredFirst.next_page! })
					expect(filteredSecond.data.map((event) => event.seq)).toEqual(expectedReverse.slice(1, 3))
					const strictlyBetween = yield* filtered({
						types: "user.message",
						"created_at[gt]": time1,
						"created_at[lt]": time2,
						limit: "100",
					})
					expect(strictlyBetween.data).toEqual([])
					const afterFirst = yield* filtered({
						types: "user.message",
						"created_at[gt]": time1,
						"created_at[lte]": time2,
						order: "desc",
					})
					expect(afterFirst.data.map((event) => event.id)).toEqual(
						two.data.map((event) => event.id),
					)
					expect((yield* page("created_at%5Bgt%5D=not-a-date")).status).toBe(400)

					counts.clear()
					const replay = yield* read(yield* open(), 2)
					const replayUsers = replay.filter(({ data }) => data.type === "user.message")
					expect(replayUsers.map(({ data }) => [data.id, data.seq, data.processed_at])).toEqual(
						[...one.data, ...two.data].map((event) => [event.id, event.seq, event.processed_at]),
					)
					expect([...counts]).toEqual([
						[key1, 1],
						[key2, 1],
					])

					counts.clear()
					missingKey = key1
					const catchingUp = yield* read(yield* open(), 2)
					const recovering = catchingUp.filter(({ data }) => data.type === "user.message")
					expect(recovering[0]?.data.processed_at).toBeNull()
					expect(recovering[1]?.data.processed_at).toBe(DateTime.formatIso(first))
					expect([...counts]).toEqual([
						[key1, 2],
						[key2, 1],
					])
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			releaseSecond.resolve()
			await closeAll()
		}
	})

	it("reads nothing from SessionView while an SSE stream is idle, and closes on archive", async () => {
		let snapshotCalls = 0
		let listCalls = 0
		let getCalls = 0
		let liveReads = 0

		const { layer: baseLayer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "unused", 1, 1),
		)
		const spySessionViewLayer = Layer.effect(
			SessionView,
			Effect.map(SessionView, (real) => ({
				...real,
				snapshot: (ref, opts) => {
					snapshotCalls += 1
					return real.snapshot(ref, opts)
				},
				list: (ref, opts) => {
					listCalls += 1
					return real.list(ref, opts)
				},
				get: (ref, opts) => {
					getCalls += 1
					return real.get(ref, opts)
				},
				events: (ref, opts) => {
					liveReads += 1
					return real.events(ref, opts)
				},
			})),
		)
		const spiedLayer = spySessionViewLayer.pipe(Layer.provideMerge(baseLayer))

		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const sessions = yield* Session
					const session = yield* createIdleSession(apiFetch)
					const sessionId = SessionId.make(session.id)

					snapshotCalls = 0
					getCalls = 0
					const streamRes = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${session.id}/events/stream`,
						headers: AUTH_HEADERS,
					})
					expect(streamRes.status).toBe(200)
					expect([snapshotCalls, getCalls]).toEqual([1, 0])

					const readerPromise = readSseUntil(
						streamRes,
						(evt) =>
							evt.type === "session.error" &&
							(evt.error as { message?: string } | undefined)?.message === "Wake idle stream",
					)

					yield* Effect.sleep("5 millis").pipe(
						Effect.repeat({ until: () => liveReads > 0 }),
						Effect.timeout("5 seconds"),
					)
					snapshotCalls = 0
					listCalls = 0
					getCalls = 0
					yield* Effect.sleep("420 millis")
					expect(snapshotCalls).toBe(0)
					expect(listCalls).toBe(0)
					expect(getCalls).toBe(0)

					yield* sessions.import(sessionId, [testNotice("Wake idle stream")], {
						commandId: "test-notice-wake",
						expectedVersion: 1,
					})
					const frames = yield* Effect.promise(() => readerPromise)
					expect(frames).toHaveLength(1)
					expect(snapshotCalls).toBe(0)
					expect(listCalls).toBe(0)
					expect(getCalls).toBe(0)

					const futureStream = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${session.id}/events/stream?after=9999`,
						headers: AUTH_HEADERS,
					})
					expect(futureStream.status).toBe(200)
					snapshotCalls = 0
					listCalls = 0
					getCalls = 0
					const futureDone = futureStream.text()
					yield* Effect.sleep("50 millis")
					expect(listCalls).toBe(0)
					expect(getCalls).toBe(0)

					const archiveRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${session.id}/archive`,
						headers: AUTH_HEADERS,
					})
					expect(archiveRes.status).toBe(200)
					const body = yield* Effect.promise(() => futureDone)
					expect(body).not.toContain("event: session.archived")
					expect(snapshotCalls).toBe(0)
					expect(listCalls).toBe(0)
				}).pipe(Effect.scoped, Effect.provide(spiedLayer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("maps every emitted session event type to the exact public JSON on list and SSE endpoints", async () => {
		const at = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z")
		const sessionId = SessionId.make("sess_capture")
		const samples: ReadonlyArray<{
			readonly event: DomainSessionEvent
			readonly expectedJson: object
		}> = [
			{
				event: new UserMessage({ content: [{ type: "text", text: "Hello" }] }),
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
				event: new UserInterrupt({ segment: 1, turn: 1 }),
				expectedJson: {
					id: `sevt_${sessionId}_2`,
					seq: 2,
					type: "user.interrupt",
					created_at: "2026-01-01T00:00:00.000Z",
					processed_at: null,
				},
			},
			{
				event: new SessionStatusRunning({ turn: 1 }),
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
				event: new SpanModelRequestStart({ model_request_start_id: "sess_1:turn:1:req:1" }),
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
				event: new AgentToolUse({
					tool_use_id: "call_1",
					name: "read",
					input: { path: "/workspace/notes.md", lines: [1, 20] },
				}),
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
				event: new AgentToolResult({
					tool_use_id: "call_1",
					content: [{ type: "text", text: "# Notes" }],
					is_error: false,
					truncated: true,
				}),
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
				event: new AgentThinking({ thinking: "Let me think" }),
				expectedJson: {
					id: `sevt_${sessionId}_7`,
					seq: 7,
					type: "agent.thinking",
					created_at: "2026-01-01T00:00:00.000Z",
					processed_at: "2026-01-01T00:00:00.000Z",
				},
			},
			{
				event: new AgentMessage({ content: [{ type: "text", text: "Hi there" }] }),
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
				event: new AgentMessage({
					content: [{ type: "text", text: "Hi..." }],
					truncated: true,
				}),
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
				event: new SpanModelRequestEnd({
					model_request_start_id: "sess_1:turn:1:req:1",
					model_usage: { input_tokens: 10, output_tokens: 5 },
					is_error: false,
				}),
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
				event: new SpanModelRequestEnd({
					model_request_start_id: "sess_1:turn:1:req:1",
					model_usage: { input_tokens: 0, output_tokens: 0 },
					is_error: null,
				}),
				expectedJson: {
					id: `sevt_${sessionId}_11`,
					seq: 11,
					type: "span.model_request_end",
					created_at: "2026-01-01T00:00:00.000Z",
					processed_at: "2026-01-01T00:00:00.000Z",
					model_request_start_id: "sess_1:turn:1:req:1",
					model_usage: { input_tokens: 0, output_tokens: 0 },
					is_error: null,
					start_event_id: `sevt_${sessionId}_4`,
				},
			},
			{
				event: new SessionStatusIdle({
					stop_reason: { type: "end_turn" },
					turn: 1,
					event_ids: "[]",
					usage: { input_tokens: 10, output_tokens: 5 },
				}),
				expectedJson: {
					id: `sevt_${sessionId}_12`,
					seq: 12,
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
				event: new SessionErrorEvent({
					error: {
						type: "provider_error",
						message: "boom",
						retry_status: { type: "exhausted" },
					},
				}),
				expectedJson: {
					id: `sevt_${sessionId}_13`,
					seq: 13,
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
				event: new AgentMcpToolUse({
					tool_use_id: "tu_9",
					mcp_server_name: "docs",
					name: "search",
					input: { query: "rate limits" },
				}),
				expectedJson: {
					id: `sevt_${sessionId}_tool_tu_9`,
					seq: 14,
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
				event: new AgentMcpToolResult({
					tool_use_id: "tu_9",
					content: [{ type: "text", text: "60 per minute" }],
					is_error: false,
				}),
				expectedJson: {
					id: `sevt_${sessionId}_15`,
					seq: 15,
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
				event: new AgentCustomToolUse({
					tool_use_id: "tu_20",
					name: "lookup_order",
					input: { order: 42 },
				}),
				expectedJson: {
					id: `sevt_${sessionId}_tool_tu_20`,
					seq: 16,
					type: "agent.custom_tool_use",
					created_at: "2026-01-01T00:00:00.000Z",
					processed_at: "2026-01-01T00:00:00.000Z",
					tool_use_id: `sevt_${sessionId}_tool_tu_20`,
					name: "lookup_order",
					input: { order: 42 },
				},
			},
			{
				event: new SessionStatusIdle({
					stop_reason: { type: "requires_action" },
					event_ids: encodeToolUseIds(["tu_20", "tu_21"]),
					turn: 1,
					usage: { input_tokens: 0, output_tokens: 0 },
				}),
				expectedJson: {
					id: `sevt_${sessionId}_17`,
					seq: 17,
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
				event: new UserToolConfirmation({
					processed_at: at,
					tool_use_id: "tu_21",
					result: "deny",
					deny_message: "No",
				}),
				expectedJson: {
					id: `sevt_${sessionId}_18`,
					seq: 18,
					type: "user.tool_confirmation",
					created_at: "2026-01-01T00:00:00.000Z",
					processed_at: "2026-01-01T00:00:00.000Z",
					tool_use_id: `sevt_${sessionId}_tool_tu_21`,
					result: "deny",
					deny_message: "No",
				},
			},
			{
				event: new UserCustomToolResult({
					processed_at: at,
					custom_tool_use_id: "tu_20",
					content: [{ type: "text", text: "shipped" }],
					is_error: true,
				}),
				expectedJson: {
					id: `sevt_${sessionId}_19`,
					seq: 19,
					type: "user.custom_tool_result",
					created_at: "2026-01-01T00:00:00.000Z",
					processed_at: "2026-01-01T00:00:00.000Z",
					custom_tool_use_id: `sevt_${sessionId}_tool_tu_20`,
					content: [{ type: "text", text: "shipped" }],
					is_error: true,
				},
			},
			{
				event: new SessionStatusTerminated({ running_turn: null, event_ids: "[]" }),
				expectedJson: {
					id: `sevt_${sessionId}_20`,
					seq: 20,
					type: "session.status_terminated",
					created_at: "2026-01-01T00:00:00.000Z",
					processed_at: "2026-01-01T00:00:00.000Z",
				},
			},
			{
				event: new SystemMessage({
					content: [{ type: "text", text: "Stay brief." }],
					processed_at: at,
				}),
				expectedJson: {
					id: `sevt_${sessionId}_21`,
					seq: 21,
					type: "system.message",
					created_at: "2026-01-01T00:00:00.000Z",
					processed_at: "2026-01-01T00:00:00.000Z",
					content: [{ type: "text", text: "Stay brief." }],
				},
			},
			{
				event: new SessionArchived(),
				expectedJson: {
					id: `sevt_${sessionId}_22`,
					seq: 22,
					type: "session.archived",
					created_at: "2026-01-01T00:00:00.000Z",
					processed_at: "2026-01-01T00:00:00.000Z",
				},
			},
		]

		const viewTags = (SessionView.definition.events ?? []).map((event) => event.tag).toSorted()
		expect([...new Set(samples.map((sample) => sample.event._tag))].toSorted()).toEqual(viewTags)

		const encodeEvent = Schema.encodeSync(Schema.toCodecJson(SessionEvent))
		const entries = samples.map((sample, index) => ({
			event: sample.event,
			state: null,
			envelope: {
				id: sessionId,
				stream: `SessionView/${sessionId}`,
				seq: index + 1,
				at,
				commandId: `cmd_${index + 1}`,
				correlationId: `corr_${index + 1}`,
			},
		}))

		for (const [index, entry] of entries.entries()) {
			const expected = samples[index]!.expectedJson
			const startEventId =
				entry.event._tag === "span.model_request_end" ? `sevt_${sessionId}_4` : undefined
			const encoded = encodeEvent(serializeSessionEvent(entry, undefined, startEventId))
			expect(encoded).toEqual(expected)
			expect(JSON.stringify(encoded)).toBe(JSON.stringify(expected))
		}

		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "unused", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const real = yield* SessionView
					const snapshot = {
						id: sessionId,
						type: "session" as const,
						workspace_id: DEFAULT_WORKSPACE_ID,
						mcp_server_credentials: [],
						machine_credentials: [],
						vault_ids: [],
						metadata: "{}",
						status: "terminated" as const,
						preview: emptySessionPreview,
						agent_id: "agent_1",
						agent_version: 1,
						environment_id: "env_1",
						title: null,
						resources: [],
						turn: 1,
						usage: { input_tokens: 10, output_tokens: 5 },
						turn_usage: { input_tokens: 10, output_tokens: 5 },
						created_at: at,
						updated_at: at,
						archived_at: at,
					}
					const stubbed: typeof real = {
						...real,
						get: () => Effect.succeedSome(snapshot),
						snapshot: () =>
							Effect.succeed({ state: snapshot, cursor: entries.length, position: null }),
						list: (_ref, options) =>
							Effect.succeed({
								entries:
									options?.order === "desc"
										? entries.filter(({ event }) => event._tag === "span.model_request_start")
										: entries,
								cursor: null,
							}),
					}
					const { fetch: apiFetch } = yield* makeApiHandler.pipe(
						Effect.provideService(SessionView, stubbed),
					)

					const listRes = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${sessionId}/events`,
						headers: AUTH_HEADERS,
					})
					expect(listRes.status).toBe(200)
					const listText = yield* Effect.promise(() => listRes.text())
					expect(listText).toBe(
						JSON.stringify({
							data: samples.map((sample) => sample.expectedJson),
							next_page: null,
						}),
					)

					const sseRes = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${sessionId}/events/stream`,
						headers: AUTH_HEADERS,
					})
					expect(sseRes.status).toBe(200)
					const sseText = yield* Effect.promise(() => sseRes.text())
					const expectedSse = samples
						.map(
							(sample, index) =>
								`id: ${index + 1}\nevent: ${sample.event._tag}\ndata: ${JSON.stringify(sample.expectedJson)}\n\n`,
						)
						.join("")
					expect(sseText).toBe(expectedSse)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("maps every event declared by SessionView.definition.events", async () => {
		const viewEvents = SessionView.definition.events ?? []
		expect(viewEvents.length).toBeGreaterThan(0)
		expect(SessionEvent.members).toHaveLength(viewEvents.length)

		const at = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z")
		const eventCodec = Schema.toCodecJson(SessionEvent)
		const encodeEvent = Schema.encodeSync(eventCodec)
		const decodeEvent = Schema.decodeUnknownSync(eventCodec)

		await Effect.runPromise(
			Effect.forEach(viewEvents, (eventSchema, index) =>
				Effect.gen(function* () {
					const [generated] = yield* Arbitrary.sampleEffect(Arbitrary.schema(eventSchema), {
						count: 1,
						seed: eventSchema.tag,
					})
					const seq = index + 1
					const mapped = serializeSessionEvent({
						envelope: { id: "sess_generated", commandId: "cmd", seq, at },
						event: generated as DomainSessionEvent,
					})
					const encoded = encodeEvent(mapped)
					const expectedId =
						Schema.is(AgentThinking)(generated) || Schema.is(AgentMessage)(generated)
							? generated.preview_origin === undefined
								? `sevt_sess_generated_${seq}`
								: `sevt_sess_generated_${generated._tag}_${generated.preview_origin.turn}_${generated.preview_origin.started_at}`
							: mapped.type === "agent.tool_use" ||
								  mapped.type === "agent.mcp_tool_use" ||
								  mapped.type === "agent.custom_tool_use"
								? mapped.tool_use_id
								: `sevt_sess_generated_${seq}`
					expect(encoded).toMatchObject({
						id: expectedId,
						seq,
						type: eventSchema.tag,
						created_at: "2026-01-01T00:00:00.000Z",
					})
					expect(decodeEvent(encoded)).toEqual(mapped)
				}),
			),
		)
	})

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
					const ref = Session.ref(SessionId.make(session.id))
					const views = yield* SessionView
					yield* views.waitFor(ref, { status: "idle", turn: 1 }, { timeout: "5 seconds" })
					yield* (yield* Session).send(new ArchiveSession({ session_id: ref.id }))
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

	it.each([0, 1])(
		"reports a Session archived before its first seeded turn after %s messages",
		async (prefix) => {
			const messages = ["First seed", "Final seed"]
			const host = InMemory.make()
			const resumed = Deferred.makeUnsafe<void>()
			let admitted: SessionId | undefined
			let modelCalls = 0
			const platform = Layer.effect(
				Domain.Platform,
				Effect.map(Domain.Platform, (base) =>
					Domain.Platform.of({
						...base,
						model: (model) =>
							Effect.map(base.model(model), (hosted) => ({
								...hosted,
								aggregate: (aggregate, kernel) =>
									Effect.map(hosted.aggregate(aggregate, kernel), (store) => ({
										...store,
										send: (id, command, meta) => {
											const send = store.send(id, command, meta)
											return aggregate === Session &&
												id === admitted &&
												meta.commandId === `initial-message:${prefix}`
												? host.control.suspended(Deferred.await(resumed)).pipe(Effect.andThen(send))
												: send
										},
									})),
							})),
					}),
				),
			).pipe(Layer.provideMerge(host.layer))
			const { layer, closeAll } = makePiDurableTestLayer(
				async (model) => {
					modelCalls += 1
					return makeAssistantReply(model, null, "Unexpected call", 1, 1)
				},
				{ platform },
			)
			try {
				await Effect.runPromise(
					Effect.gen(function* () {
						const real = yield* AdmitSessionWithMessagesDecision
						const mount = yield* AdmitMountedSessionDecision
						const sessions = yield* Session
						const views = yield* SessionView
						let delayArchiveRead = prefix !== 0
						const archiveAdmitted = <A, E>(id: SessionId, commit: Effect.Effect<A, E>) =>
							Effect.gen(function* () {
								if (admitted !== undefined) {
									return yield* commit
								}
								admitted = id
								const receipt = yield* commit
								if (prefix === 1) {
									yield* sessions.send(
										new RecordInitialMessage({
											session_id: id,
											content: messageContent("First seed"),
											remaining: 2,
										}),
										{ commandId: "initial-message:0" },
									)
								}
								yield* sessions.send(new ArchiveSession({ session_id: id }))
								yield* Deferred.succeed(resumed, undefined)
								return receipt
							})
						const { fetch: apiFetch } = yield* makeApiHandler.pipe(
							Effect.provideService(AdmitSessionWithMessagesDecision, {
								...real,
								send: (command, options) =>
									archiveAdmitted(command.session_id, real.send(command, options)),
							}),
							Effect.provideService(AdmitMountedSessionDecision, {
								...mount,
								send: (command, options) =>
									archiveAdmitted(command.session_id, mount.send(command, options)),
							}),
							Effect.provideService(SessionView, {
								...views,
								waitFor: (ref, filter, options) =>
									delayArchiveRead && ref.id === admitted
										? Effect.fail(new Domain.WaitTimeout({ view: "SessionView", key: ref.id }))
										: views.waitFor(ref, filter, options),
							}),
						)
						const prototype = yield* createIdleSession(apiFetch)
						const prototypeResponse = yield* sendRequest(apiFetch, {
							method: "GET",
							path: `/v1/sessions/${prototype.id}`,
							headers: AUTH_HEADERS,
						})
						const { agent } = (yield* Effect.promise(() => prototypeResponse.json())) as {
							readonly agent: { readonly id: string }
						}
						const resources: Array<{ type: "memory_store"; memory_store_id: string }> = []
						if (prefix !== 0) {
							const memory = yield* sendRequest(apiFetch, {
								method: "POST",
								path: "/v1/memory_stores",
								headers: AUTH_HEADERS,
								body: { name: "Seeded Session memory" },
							})
							expect(memory.status).toBe(201)
							const { id } = (yield* Effect.promise(() => memory.json())) as { readonly id: string }
							resources.push({ type: "memory_store", memory_store_id: id })
						}
						const create = sendRequest(apiFetch, {
							method: "POST",
							path: "/v1/sessions",
							headers: { ...AUTH_HEADERS, "idempotency-key": `archive-before-seed-${prefix}` },
							body: {
								agent: agent.id,
								environment_id: prototype.environment_id,
								initial_events: asInitialEvents(messages),
								resources,
							},
						})
						const response = yield* create
						const created = yield* Effect.promise(() => response.json())
						const id = admitted
						if (id === undefined) {
							return yield* Effect.die(new Error("Seeded admission was never called."))
						}
						if (delayArchiveRead) {
							expect(response.status).toBe(503)
							expect(response.headers.get("x-should-retry")).toBe("true")
							expect(created).toMatchObject({ error: { type: "service_unavailable" } })
							delayArchiveRead = false
						} else {
							expect(response.status).toBe(201)
						}
						const get = yield* sendRequest(apiFetch, {
							method: "GET",
							path: `/v1/sessions/${id}`,
							headers: AUTH_HEADERS,
						})
						expect(get.status).toBe(200)
						const actual = yield* Effect.promise(() => get.json())
						expect(actual).toMatchObject({
							id,
							status: "terminated",
							turn: 0,
							archived_at: expect.any(String),
							updated_at: expect.any(String),
						})
						if (response.status === 201) {
							expect(created).toEqual(actual)
						}
						const replay = yield* create
						expect(replay.status).toBe(201)
						expect(yield* Effect.promise(() => replay.json())).toEqual(actual)
						const history = yield* views.list(Session.ref(id), { take: 20 })
						const events = history.entries.map(({ event }) => event)
						expect(
							events.flatMap((event) =>
								event._tag === "user.message" ? event.content.map(({ text }) => text) : [],
							),
						).toEqual(messages.slice(0, prefix))
						expect(events.filter(({ _tag }) => _tag === "session.status_running")).toHaveLength(0)
						expect(modelCalls).toBe(0)
					}).pipe(Effect.scoped, Effect.provide(layer)),
				)
			} finally {
				Deferred.doneUnsafe(resumed, Effect.void)
				await closeAll()
			}
		},
	)

	it.each([
		{
			name: "single-block",
			messages: mixedInitialMessagesAt(MAX_SESSION_INITIAL_MESSAGES_BYTES).map(messageContent),
		},
		{
			name: "multi-block",
			messages: [
				[...messageContent("first"), ...messageContent(""), ...messageContent("last")],
				messageContent("another message"),
			],
		},
	])("recovers initial messages from a committed $name plan", async ({ messages }) => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 1, 1),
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
					const decision = yield* AdmitSessionWithMessagesDecision
					const session_id = SessionId.make("sess_initial_resume")
					yield* decision.send(
						new AdmitSessionWithMessages({
							session_id,
							agent_id: AgentId.make(agent.id),
							agent_version: null,
							environment_id: EnvironmentId.make(base.environment_id),
							title: null,
							mcp_server_credentials: "[]",
							initial_messages: {
								count: messages.length,
								messages: encodeInitialMessages(messages),
							},
						}),
					)
					const views = yield* SessionView
					const ref = Session.ref(session_id)
					yield* views.waitFor(ref, { turn: 1 }, { timeout: "5 seconds" })
					const history = yield* views.list(ref, { take: 100 })
					const recorded = history.entries.flatMap(({ event }) =>
						event._tag === "user.message" ? [event.content.map(({ text }) => text)] : [],
					)
					expect(recorded).toHaveLength(messages.length)
					expect(recorded).toEqual(messages.map((content) => content.map(({ text }) => text)))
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
					const view = yield* SessionView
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
						const history = yield* view.list(Session.ref(SessionId.make(session.id)), { take: 100 })
						const recorded = history.entries.flatMap(({ event }) =>
							event._tag === "user.message" ? event.content.map(({ text }) => text) : [],
						)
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
						error: { message: "Request body is too large." },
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
					const automatedSession = Session.ref(SessionId.make(`sess_${automation.id}_1`))
					yield* view.waitFor(automatedSession, { turn: 1 }, { timeout: "5 seconds" })
					const history = yield* view.list(automatedSession, { take: 10 })
					const initial = history.entries.find(({ event }) => event._tag === "user.message")?.event
					expect(initial?._tag === "user.message" && initial.content[0]?.text === text).toBe(true)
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
					const realAdmit = yield* AdmitSessionDecision
					const realSessions = yield* Session
					const sessionViews = yield* SessionView

					const admittedSessionIds: Array<string> = []
					const sentUserMessages: Array<string> = []
					let lastUserMessageCommit:
						| { readonly stream: string; readonly version: number }
						| undefined
					let dropNextAdmitReceipt = false
					let dropNextUserMessageReceipt = false

					const wrappedAdmit: typeof realAdmit = {
						...realAdmit,
						send: (
							command: Parameters<typeof realAdmit.send>[0],
							options?: Parameters<typeof realAdmit.send>[1],
						) => {
							admittedSessionIds.push(command.session_id)
							const call = realAdmit.send(command, options)
							if (dropNextAdmitReceipt) {
								dropNextAdmitReceipt = false
								return call.pipe(Effect.andThen(Effect.die(new Error("receipt lost"))))
							}
							return call
						},
					}

					const wrappedSessions: typeof realSessions = {
						...realSessions,
						send: ((
							command: Parameters<typeof realSessions.send>[0],
							options?: Parameters<typeof realSessions.send>[1],
						) => {
							const call = realSessions.send(command, options).pipe(
								Effect.tap((receipt) =>
									Effect.sync(() => {
										if (command._tag === "SendUserMessage") {
											sentUserMessages.push(command.content.map(({ text }) => text).join("\n"))
											lastUserMessageCommit = receipt.commits[0]
										}
									}),
								),
							)
							if (command._tag === "SendUserMessage" && dropNextUserMessageReceipt) {
								dropNextUserMessageReceipt = false
								return call.pipe(Effect.andThen(Effect.die(new Error("message receipt lost"))))
							}
							return call
						}) as typeof realSessions.send,
					}

					const { fetch: apiFetch } = yield* makeApiHandler.pipe(
						Effect.provideService(AdmitSessionDecision, wrappedAdmit),
						Effect.provideService(Session, wrappedSessions),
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
					expect((yield* realSessions.get(SessionId.make(sess1.id)))._tag).toBe("Idle")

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

					const sessionBeforeConflict = yield* realSessions.get(SessionId.make(sess1.id))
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
					expect(yield* realSessions.get(SessionId.make(sess1.id))).toEqual(sessionBeforeConflict)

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

					if (lastUserMessageCommit !== undefined) {
						yield* sessionViews.get(Session.ref(eventsSessionId), {
							atLeast: lastUserMessageCommit,
						})
					}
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

describe("Session delete", () => {
	it("erases every runtime generation and the event history, and keeps the ID taken", async () => {
		const { layer, closeAll, erasedConversations, unreachable } = makePiDurableTestLayer(
			async (model) => makeAssistantReply(model, null, "ok", 1, 1),
		)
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
					expect(
						(yield* call("POST", `${path}/runtime`, { harness: "pi", model: "gpt-4o-mini" }))
							.status,
					).toBe(200)
					yield* sendAndSettle(apiFetch, deleted.id, ["Again"], 2)

					unreachable.add(conversationName(deleted.id, 1))
					const unfinished = yield* call("DELETE", path)
					expect(unfinished.status).toBe(503)
					expect(unfinished.headers.get("x-should-retry")).toBe("true")
					const archived = yield* call("GET", path)
					expect(archived.status).toBe(200)
					expect(
						((yield* Effect.promise(() => archived.json())) as { archived_at: string | null })
							.archived_at,
					).not.toBeNull()

					unreachable.delete(conversationName(deleted.id, 1))
					const removed = yield* call("DELETE", path)
					expect(removed.status).toBe(200)
					expect(yield* Effect.promise(() => removed.json())).toEqual({
						id: deleted.id,
						type: "session_deleted",
					})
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
					expect((yield* (yield* Session).get(SessionId.make(deleted.id)))._tag).toBe("Deleted")
					const history = yield* (yield* SessionView).list(
						Session.ref(SessionId.make(deleted.id)),
						{
							take: 10,
						},
					)
					expect(history.entries).toEqual([])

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
			const { layer, closeAll, actionDelivery, erasedConversations } = makePiDurableTestLayer(
				async (model, _context, signal) => {
					modelEntered.resolve()
					await Promise.race([
						modelRelease.promise,
						new Promise<void>((resolve) => {
							signal?.addEventListener("abort", () => resolve(), { once: true })
						}),
					])
					return makeAssistantReply(model, null, "late", 1, 1)
				},
			)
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
						expect(first.status).toBe(firstAction === "archive" ? 200 : 503)
						expect(erasedConversations).toEqual([])
						const stillWaiting = yield* remove()
						expect(stillWaiting.status).toBe(503)
						expect(stillWaiting.headers.get("x-should-retry")).toBe("true")
						expect(erasedConversations).toEqual([])

						actionDelivery.beforeAbort = Effect.void
						const removed = yield* remove()
						expect(removed.status).toBe(200)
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
