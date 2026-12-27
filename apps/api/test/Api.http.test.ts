import { readFile, readdir } from "node:fs/promises"
import { AgentId } from "@checkfu/domain/Agent"
import { EnvironmentId } from "@checkfu/domain/Environment"
import { Harness, SessionId, MAX_IDENTIFIER_LENGTH } from "@checkfu/domain/Session"
import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import { describe, expect, it } from "@effect/vitest"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as HttpEffect from "effect/http/HttpEffect"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Layer from "effect/Layer"
import { inspect } from "node:util"
import { RpcCallError } from "alchemy/Rpc"
import * as Logger from "effect/Logger"
import * as References from "effect/References"
import * as Scope from "effect/Scope"
import * as Tracer from "effect/Tracer"
import {
	RELEASE_VERSION,
	REQUEST_ID_HEADER,
	RequestId,
	SessionEventTypes,
	apiError,
	statusOf,
} from "../src/Http/Api.ts"
import { MAX_AGENT_BODY_BYTES, handled, toApiError } from "../src/Http/HttpHelpers.ts"
import { MAX_SESSION_BODY_BYTES } from "@checkfu/sdk/Limits"
import { ApiTracerDisabledWhen, makeApiHandler } from "../src/Http/Router.ts"
import { AgentVersionLookupTimeout } from "../src/Harness/SessionHarness.ts"
import { orDieObjectUpdating } from "../src/Placement.ts"
import { SessionRunner } from "../src/Session/SessionRunner.ts"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import type { TenantClientService } from "../src/Tenant/TenantClient.ts"
import {
	AUTH_HEADERS,
	createIdleSession,
	extractConversationMessageCount,
	extractLastUserText,
	extractSystemText,
	makeAssistantReply,
	makePiDurableTestLayer,
	openApiDocument,
	providerError,
	readSseUntil,
	sendRequest,
	TEST_API_KEY,
	runSessionTurn,
} from "./helpers/ApiHarness.ts"
import type { RecordedModelCall } from "./helpers/ApiHarness.ts"

describe("HTTP API routing, auth, validation, and quickstart", () => {
	it("runs the full multi-turn quickstart flow through real pi-durable: agent -> environment -> session -> SSE -> archive", async () => {
		const seenCalls: Array<RecordedModelCall> = []

		const { layer, closeAll } = makePiDurableTestLayer(async (model, context) => {
			const lastUserText = extractLastUserText(context)
			seenCalls.push({
				provider: model.provider,
				modelId: model.id,
				systemPrompt: extractSystemText(context),
				messageCount: extractConversationMessageCount(context),
				lastUserText,
			})
			return makeAssistantReply(model, "Planning reply", `Echo: ${lastUserText}`, 15, 7)
		})

		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler

					const healthRes = yield* sendRequest(apiFetch, { method: "GET", path: "/health" })
					expect(healthRes.status).toBe(200)
					expect(healthRes.headers.get("checkfu-release-revision")).toBeNull()
					expect(yield* Effect.promise(() => healthRes.json())).toEqual({
						status: "ok",
						version: RELEASE_VERSION,
						browser: "disabled",
					})
					const { fetch: browserFetch } = yield* makeApiHandler.pipe(
						Effect.provide(
							ConfigProvider.layer(ConfigProvider.fromUnknown({ CHECKFU_BROWSER_ENABLED: "true" })),
						),
					)
					const withBrowser = yield* sendRequest(browserFetch, { method: "GET", path: "/health" })
					expect(yield* Effect.promise(() => withBrowser.json())).toMatchObject({
						browser: "enabled",
					})

					const createAgentRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/agents",
						headers: AUTH_HEADERS,
						body: {
							name: "Coding Assistant",
							model: "gpt-4o-mini",
							system: "You are helpful.",
						},
					})
					expect(createAgentRes.status).toBe(201)
					const agentV1 = (yield* Effect.promise(() => createAgentRes.json())) as {
						id: string
						version: number
						model: { id: string }
					}
					expect(agentV1.id).toMatch(/^agent_/)
					expect(agentV1.version).toBe(1)

					const updateAgentRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/agents/${agentV1.id}`,
						headers: AUTH_HEADERS,
						body: {
							version: 1,
							system: "You are concise.",
						},
					})
					expect(updateAgentRes.status).toBe(200)
					const agentV2 = (yield* Effect.promise(() => updateAgentRes.json())) as {
						version: number
						system: string
					}
					expect(agentV2.version).toBe(2)
					expect(agentV2.system).toBe("You are concise.")

					const createEnvRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/environments",
						headers: AUTH_HEADERS,
						body: { name: "default-cloud" },
					})
					expect(createEnvRes.status).toBe(201)
					const env = (yield* Effect.promise(() => createEnvRes.json())) as {
						id: string
						config: { type: string }
					}
					expect(env.id).toMatch(/^env_/)
					expect(env.config.type).toBe("cloud")

					const createSessRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/sessions",
						headers: AUTH_HEADERS,
						body: {
							agent: agentV1.id,
							environment_id: env.id,
							title: "Quickstart Session",
						},
					})
					expect(createSessRes.status).toBe(201)
					const session = (yield* Effect.promise(() => createSessRes.json())) as {
						id: string
						status: string
						agent: { id: string; version: number }
						environment_id: string
					}
					expect(session.id).toMatch(/^sess_/)
					expect(session.agent).toMatchObject({ type: "agent", id: agentV1.id, version: 2 })

					const streamRes = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${session.id}/events/stream`,
						headers: AUTH_HEADERS,
					})
					expect(streamRes.status).toBe(200)
					expect(streamRes.headers.get("content-type")).toContain("text/event-stream")

					const sendTurn1Res = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${session.id}/events`,
						headers: AUTH_HEADERS,
						body: {
							events: [
								{
									type: "user.message",
									content: [{ type: "text", text: "Hello Checkfu!" }],
								},
							],
						},
					})
					expect(sendTurn1Res.status).toBe(200)

					const turn1Frames = yield* Effect.promise(() =>
						readSseUntil(streamRes, (evt) => evt.type === "session.status_idle"),
					)
					expect(turn1Frames.map((frame) => frame.event)).toEqual([
						"user.message",
						"session.status_running",
						"span.model_request_start",
						"agent.thinking",
						"agent.message",
						"span.model_request_end",
						"session.status_idle",
					])
					const agentMsgFrame = turn1Frames.find((f) => f.event === "agent.message")
					expect(agentMsgFrame?.data.content).toEqual([
						{ type: "text", text: "Echo: Hello Checkfu!" },
					])

					expect(
						turn1Frames.find((frame) => frame.event === "agent.thinking")?.data,
					).not.toHaveProperty("content")
					const thinkingOf = (query: string) =>
						sendRequest(apiFetch, {
							method: "GET",
							path: `/v1/sessions/${session.id}/events${query}`,
							headers: AUTH_HEADERS,
						})
					const listed = yield* thinkingOf("?types=agent.thinking&include=thinking")
					expect(yield* Effect.promise(() => listed.json())).toMatchObject({
						data: [{ type: "agent.thinking", content: [{ type: "text", text: "Planning reply" }] }],
					})
					expect((yield* thinkingOf("?include=reasoning")).status).toBe(400)
					const replayed = yield* thinkingOf("/stream?after=0&include=thinking")
					const replayedFrames = yield* Effect.promise(() =>
						readSseUntil(replayed, (evt) => evt.type === "session.status_idle"),
					)
					expect(
						replayedFrames.find((frame) => frame.event === "agent.thinking")?.data.content,
					).toEqual([{ type: "text", text: "Planning reply" }])

					const lastTurn1Seq = turn1Frames.at(-1)!.id
					const turn2Stream = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${session.id}/events/stream?after=${lastTurn1Seq}`,
						headers: AUTH_HEADERS,
					})
					const sendTurn2Res = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${session.id}/events`,
						headers: AUTH_HEADERS,
						body: {
							events: [
								{
									type: "user.message",
									content: [{ type: "text", text: "Follow up!" }],
								},
							],
						},
					})
					expect(sendTurn2Res.status).toBe(200)
					const turn2Frames = yield* Effect.promise(() =>
						readSseUntil(turn2Stream, (evt) => evt.type === "session.status_idle"),
					)
					expect(turn2Frames.find((f) => f.event === "agent.message")?.data.content).toEqual([
						{ type: "text", text: "Echo: Follow up!" },
					])

					const listRes = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${session.id}/events?limit=3`,
						headers: AUTH_HEADERS,
					})
					expect(listRes.status).toBe(200)
					const page1 = (yield* Effect.promise(() => listRes.json())) as {
						data: ReadonlyArray<{ type: string; processed_at: string | null }>
						next_page: string | null
					}
					expect(page1.data).toHaveLength(3)
					expect(page1.next_page).toBe("3")
					expect(page1.data[0]).toMatchObject({
						type: "user.message",
						processed_at: expect.any(String),
					})
					const page2 = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${session.id}/events?limit=3&page=${page1.next_page}`,
						headers: AUTH_HEADERS,
					})
					expect(yield* Effect.promise(() => page2.json())).toMatchObject({
						data: [{ seq: 4 }, { seq: 5 }, { seq: 6 }],
						next_page: "6",
					})

					const getSessRes = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${session.id}`,
						headers: AUTH_HEADERS,
					})
					const updatedSession = (yield* Effect.promise(() => getSessRes.json())) as {
						status: string
						turn: number
						usage: { input_tokens: number; output_tokens: number }
					}
					expect(updatedSession.status).toBe("idle")
					expect(updatedSession.turn).toBe(2)
					expect(updatedSession.usage).toEqual({ input_tokens: 30, output_tokens: 14 })

					const archiveRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${session.id}/archive`,
						headers: AUTH_HEADERS,
					})
					expect(archiveRes.status).toBe(200)
					const archived = (yield* Effect.promise(() => archiveRes.json())) as {
						status: string
						archived_at: string | null
					}
					expect(archived.status).toBe("terminated")
					expect(archived.archived_at).not.toBeNull()
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}

		expect(seenCalls).toHaveLength(2)
		expect(seenCalls[0]).toMatchObject({
			provider: "openai",
			modelId: "gpt-4o-mini",
			messageCount: 1,
			lastUserText: "Hello Checkfu!",
		})
		expect(seenCalls[0]?.systemPrompt).toContain("You are concise.")
		expect(seenCalls[1]).toMatchObject({
			provider: "openai",
			modelId: "gpt-4o-mini",
			messageCount: 3,
			lastUserText: "Follow up!",
		})
	})

	it("applies the event-batch body limit to the endpoint, with or without a trailing slash", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const events = Array.from({ length: 8 }, () => ({
						type: "user.message",
						content: [{ type: "text", text: "é".repeat(16_384) }],
					}))
					expect(new TextEncoder().encode(JSON.stringify({ events })).length).toBeGreaterThan(
						160 * 1024,
					)
					const session = yield* createIdleSession(apiFetch)
					for (const suffix of ["", "/"]) {
						const target = yield* createIdleSession(apiFetch)
						const res = yield* sendRequest(apiFetch, {
							method: "POST",
							path: `/v1/sessions/${target.id}/events${suffix}`,
							headers: AUTH_HEADERS,
							body: { events },
						})
						expect(res.status).toBe(200)
					}
					const tooLarge = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${session.id}/events`,
						headers: AUTH_HEADERS,
						body: { events, padding: "x".repeat(900_000) },
					})
					expect(tooLarge.status).toBe(413)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("enforces CHECKFU_API_KEY auth on /v1/* and fails closed when unconfigured", async () => {
		const release = "a".repeat(40)
		const opened: Array<string> = []
		const { layer: authedLayer, closeAll: closeAuthed } = makePiDurableTestLayer(
			async (model) => makeAssistantReply(model, null, "ok", 1, 1),
			{
				env: { CHECKFU_API_KEY: TEST_API_KEY, CHECKFU_DEPLOY_SOURCE_REVISION: release },
				wrapSessionClient: (inner) => ({
					forSession: (sessionId) => {
						opened.push(sessionId)
						return inner.forSession(sessionId)
					},
				}),
			},
		)
		const { layer: unconfiguredLayer, closeAll: closeUnconfigured } = makePiDurableTestLayer(
			async (model) => makeAssistantReply(model, null, "ok", 1, 1),
			{ env: {} },
		)

		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler

					const noAuthRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/agents",
						body: { name: "A", model: "gpt-4o-mini" },
					})
					expect(noAuthRes.status).toBe(401)
					expect(noAuthRes.headers.get("www-authenticate")).toBe("Bearer")

					const wrongAuthRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/agents",
						headers: { authorization: "Bearer wrong-key" },
						body: { name: "A", model: "gpt-4o-mini" },
					})
					expect(wrongAuthRes.status).toBe(401)
					expect(wrongAuthRes.headers.get("www-authenticate")).toBe("Bearer")

					const xApiKeyRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/agents",
						headers: { "x-api-key": TEST_API_KEY },
						body: { name: "A", model: "gpt-4o-mini" },
					})
					expect(xApiKeyRes.status).toBe(201)

					const verify = (headers?: Record<string, string>) =>
						sendRequest(apiFetch, {
							method: "GET",
							path: "/v1/auth/verify",
							...(headers === undefined ? {} : { headers }),
						})
					for (const headers of [AUTH_HEADERS, { "x-api-key": TEST_API_KEY }]) {
						const verified = yield* verify(headers)
						expect(verified.status).toBe(200)
						expect(yield* Effect.promise(() => verified.json())).toEqual({
							type: "authentication_verified",
						})
						expect(verified.headers.get("cache-control")).toBe("no-store")
						expect(verified.headers.get("checkfu-release-revision")).toBe(release)
					}
					for (const headers of [undefined, { authorization: "Bearer wrong-key" }]) {
						const refused = yield* verify(headers)
						expect(refused.status).toBe(401)
						expect(refused.headers.get("www-authenticate")).toBe("Bearer")
						expect(refused.headers.get("checkfu-release-revision")).toBeNull()
					}
					const health = yield* sendRequest(apiFetch, { method: "GET", path: "/health" })
					expect(health.status).toBe(200)
					expect(health.headers.get("checkfu-release-revision")).toBe(release)
					const jwks = yield* sendRequest(apiFetch, {
						method: "GET",
						path: "/.well-known/jwks.json",
					})
					expect(jwks.status).toBe(200)
					expect(jwks.headers.get("cache-control")).toBeNull()
					const callback = (authorization?: string) =>
						sendRequest(apiFetch, {
							method: "POST",
							path: "/v1/sessions/sesn_none/tool_callbacks/sevt_none",
							headers: authorization === undefined ? {} : { authorization },
							body: { content: [{ type: "text", text: "done" }] },
						})
					expect((yield* callback("Basic abc")).status).toBe(401)
					expect((yield* callback("Bearer tcb_unknown")).status).toBe(401)
					expect(opened).toEqual([])
					expect(yield* Effect.promise(() => jwks.json())).toEqual({ keys: [] })
				}).pipe(Effect.scoped, Effect.provide(authedLayer)),
			)

			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler

					const healthRes = yield* sendRequest(apiFetch, { method: "GET", path: "/health" })
					expect(healthRes.status).toBe(200)

					const unconfiguredRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/agents",
						headers: AUTH_HEADERS,
						body: { name: "A", model: "gpt-4o-mini" },
					})
					expect(unconfiguredRes.status).toBe(503)

					const unconfiguredVerify = yield* sendRequest(apiFetch, {
						method: "GET",
						path: "/v1/auth/verify",
						headers: AUTH_HEADERS,
					})
					expect(unconfiguredVerify.status).toBe(503)
				}).pipe(Effect.scoped, Effect.provide(unconfiguredLayer)),
			)
		} finally {
			await closeAuthed()
			await closeUnconfigured()
		}
	})

	it("publishes the token rules the vault API enforces on credential create and update", () => {
		interface Node {
			readonly $ref?: string
			readonly type?: string
			readonly minLength?: number
			readonly pattern?: string
			readonly properties?: Readonly<Record<string, Node>>
			readonly anyOf?: ReadonlyArray<Node>
			readonly allOf?: ReadonlyArray<Node>
		}
		const spec = openApiDocument<{
			readonly paths: Record<
				string,
				Record<
					string,
					{
						readonly requestBody?: {
							readonly content?: Record<string, { readonly schema?: Node }>
						}
					}
				>
			>
			readonly components?: { readonly schemas?: Record<string, Node> }
		}>()
		const schemas = spec.components?.schemas ?? {}
		const tokens = (node: Node | undefined, seen: Set<Node> = new Set()): ReadonlyArray<Node> => {
			if (node === undefined || seen.has(node)) {
				return []
			}
			seen.add(node)
			if (node.$ref !== undefined) {
				return tokens(schemas[node.$ref.replace(/^#\/components\/schemas\//u, "")], seen)
			}
			const own = node.properties?.["token"]
			return [
				...(own === undefined ? [] : [own]),
				...Object.values(node.properties ?? {}).flatMap((child) => tokens(child, seen)),
				...[...(node.anyOf ?? []), ...(node.allOf ?? [])].flatMap((child) => tokens(child, seen)),
			]
		}
		const strings = (node: Node): ReadonlyArray<Node> =>
			node.anyOf === undefined ? [node] : node.anyOf.filter((member) => member.type === "string")
		for (const [path, method] of [
			["/v1/vaults/{vault_id}/catalog_credentials", "post"],
			["/v1/vaults/{vault_id}/credentials", "post"],
			["/v1/vaults/{vault_id}/credentials/{credential_id}", "post"],
		] as const) {
			const body = spec.paths[path]?.[method]?.requestBody?.content?.["application/json"]?.schema
			const published = tokens(body).flatMap(strings)
			expect(published.length, `${method} ${path}`).toBeGreaterThan(0)
			for (const token of published) {
				expect(token).toMatchObject({ type: "string", minLength: 8, pattern: "^[!-~]+$" })
			}
		}
	})

	it("rejects missing and wrong credentials on every operation that uses the API key", async () => {
		const noApiKeyOperations = [
			"GET /v1/files/{file_id}/download",
			"GET /v1/artifacts/{artifact_id}/download",
			"GET /health",
			"GET /v1/invites/accept",
			"POST /v1/invites/accept",
			"GET /.well-known/jwks.json",
			"POST /v1/sessions/{session_id}/tool_callbacks/{custom_tool_use_id}",
			"GET /connect/{token}",
			"POST /connect/{token}",
			"GET /connect/callback/{issuer}",
			"GET /v1/incoming/{binding_id}",
			"POST /v1/incoming/{binding_id}",
			"POST /v1/incoming/{binding_id}/{kind}/{nonce}",
		]
		const spec = openApiDocument<{
			readonly paths: Record<
				string,
				Record<string, { readonly security?: ReadonlyArray<Record<string, ReadonlyArray<string>>> }>
			>
		}>()
		const operations = Object.entries(spec.paths).flatMap(([path, methods]) =>
			Object.entries(methods).map(([method, operation]) => ({
				label: `${method.toUpperCase()} ${path}`,
				method: method.toUpperCase(),
				usesRunnerKey: operation.security?.some((auth) => auth["runnerKey"] !== undefined),
				path,
				requestPath: path.replaceAll(/\{[^}]+\}/g, "missing"),
			})),
		)
		const apiKeyOperations = operations.filter((operation) => !operation.usesRunnerKey)
		const guarded = apiKeyOperations.filter(
			(operation) => !noApiKeyOperations.includes(operation.label),
		)
		expect(apiKeyOperations.length - guarded.length).toBe(noApiKeyOperations.length)
		expect(guarded.length).toBeGreaterThanOrEqual(15)
		expect(guarded.filter((operation) => !operation.path.startsWith("/v1/"))).toEqual([])

		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "unused", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const attempts: ReadonlyArray<Record<string, string>> = [
						{},
						{ authorization: "Bearer wrong-key" },
						{ "x-api-key": "wrong-key" },
					]
					for (const operation of guarded) {
						for (const headers of attempts) {
							const res = yield* sendRequest(apiFetch, {
								method: operation.method,
								path: operation.requestPath,
								headers,
							})
							expect(`${operation.label} -> ${res.status}`).toBe(`${operation.label} -> 401`)
							expect(res.headers.get("www-authenticate")).toBe("Bearer")
						}
					}
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("fails closed with 503 when CHECKFU_API_KEY is set to an empty string", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(
			async (model) => makeAssistantReply(model, null, "unused", 1, 1),
			{ env: { CHECKFU_API_KEY: "" } },
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const res = yield* sendRequest(apiFetch, {
						method: "GET",
						path: "/v1/sessions/missing",
						headers: AUTH_HEADERS,
					})
					expect(res.status).toBe(503)
					const health = yield* sendRequest(apiFetch, { method: "GET", path: "/health" })
					expect(health.status).toBe(200)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("enforces body size limits and rejects a turn with no admitted user message", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "unused", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const provider = yield* Harness

					const hugeEnvRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/environments",
						headers: AUTH_HEADERS,
						body: {
							name: "Huge Env",
							description: "x".repeat(MAX_SESSION_BODY_BYTES),
						},
					})
					expect(hugeEnvRes.status).toBe(413)

					const hugeAgentRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/agents",
						headers: AUTH_HEADERS,
						body: {
							name: "Huge Agent",
							model: "gpt-4o-mini",
							system: "x".repeat(MAX_AGENT_BODY_BYTES + 1),
						},
					})
					expect(hugeAgentRes.status).toBe(413)

					const escaped = String.raw`\u00e9`.repeat(4096)
					const resources = Array.from(
						{ length: 8 },
						(_, index) =>
							`{"type":"memory_store","memory_store_id":"memstore_${index}","instructions":"${escaped}"}`,
					)
					const escapedSession = `{"agent":"agent_1","environment_id":"env_1","resources":[${resources}]}`
					expect(escapedSession.length).toBeGreaterThan(192 * 1024)
					const sessionOf = (body: string) =>
						sendRequest(apiFetch, {
							method: "POST",
							path: "/v1/sessions",
							headers: AUTH_HEADERS,
							rawBody: body,
						})
					expect((yield* sessionOf(escapedSession)).status).toBe(404)
					const hugeSession = `{"agent":"agent_1","environment_id":"env_1","title":"${"x".repeat(MAX_SESSION_BODY_BYTES)}"}`
					expect((yield* sessionOf(hugeSession)).status).toBe(413)

					const okAgentRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/agents",
						headers: AUTH_HEADERS,
						body: { name: "Ok Agent", model: "gpt-4o-mini" },
					})
					const okAgent = (yield* Effect.promise(() => okAgentRes.json())) as { id: string }

					const emptyTurnErr = yield* Effect.flip(
						runSessionTurn(provider, {
							last_reply_turn: 0,
							segment: 1,
							session_id: SessionId.make("sess_missing_events"),
							agent_id: okAgent.id,
							agent_version: 1,
							environment_id: "env_1",
							resources: [],
							turn: 5,
							input: [],
						}),
					)
					expect(providerError(emptyTurnErr).error_type).toBe("invalid_turn_input")
					expect(providerError(emptyTurnErr).terminal).toBe(false)
				}).pipe(
					Effect.scoped,
					Effect.provide(
						Layer.succeed(AgentVersionLookupTimeout, "60 millis").pipe(Layer.provideMerge(layer)),
					),
				),
			)
		} finally {
			await closeAll()
		}
	})

	it("rejects cursor and limit parameters that are not plain non-negative integers", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "unused", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const session = yield* createIdleSession(apiFetch)
					for (const query of ["page=1e2", "page=0x10", "page=%20", "limit=5.0", "limit=1e1"]) {
						const res = yield* sendRequest(apiFetch, {
							method: "GET",
							path: `/v1/sessions/${session.id}/events?${query}`,
							headers: AUTH_HEADERS,
						})
						expect({ query, status: res.status }).toEqual({ query, status: 400 })
					}
					const plain = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${session.id}/events?page=0&limit=10`,
						headers: AUTH_HEADERS,
					})
					expect(plain.status).toBe(200)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("rejects request body fields the published schema does not declare", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "unused", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const session = yield* createIdleSession(apiFetch)
					const agent = { name: "Assistant", model: "gpt-4o-mini" }
					const cases: ReadonlyArray<readonly [path: string, body: unknown, diagnostic: string]> = [
						[
							"/v1/agents",
							{ ...agent, nmae: "Assistant" },
							'Unknown field "nmae". Did you mean "name"?',
						],
						[
							"/v1/agents",
							{ ...agent, sytem: "Be brief." },
							'Unknown field "sytem". Did you mean "system"?',
						],
						[
							"/v1/agents",
							{ ...agent, model: { id: "gpt-4o-mini", speed: "fast" } },
							'Unknown field "speed". Expected one of "id", "fallbacks", "effort", "provider_credential_id".\n  at model.speed',
						],
						[
							"/v1/environments",
							{ name: "default", confg: {} },
							'Unknown field "confg". Did you mean "config"?',
						],
						[
							"/v1/sessions",
							{ agent: "agent_any", environment_id: session.environment_id, titel: "x" },
							'Unknown field "titel". Did you mean "title"?',
						],
						[
							`/v1/sessions/${session.id}/events`,
							{ events: [{ type: "user.interrupt", reason: "stop" }] },
							'Unknown field "reason". Expected one of "id", "type", "actor".\n  at events[0].reason',
						],
					]
					for (const [path, body, diagnostic] of cases) {
						const res = yield* sendRequest(apiFetch, {
							method: "POST",
							path,
							headers: AUTH_HEADERS,
							body,
						})
						const envelope = (yield* Effect.promise(() => res.json())) as {
							request_id: string
							error: { type: string; message: string }
						}
						expect({ path, status: res.status, type: envelope.error.type }).toEqual({
							path,
							status: 400,
							type: "invalid_request_error",
						})
						expect(envelope.request_id).toBeTruthy()
						expect(envelope.error.message).toBe(diagnostic)
					}

					const declared = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/agents",
						headers: AUTH_HEADERS,
						body: { ...agent, system: "Be brief." },
					})
					expect(declared.status).toBe(201)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("accepts a full-size batch of non-ASCII user messages", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const session = yield* createIdleSession(apiFetch)
					const text = "漢".repeat(16_384)
					const res = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${session.id}/events`,
						headers: AUTH_HEADERS,
						body: {
							events: Array.from({ length: 4 }, () => ({
								type: "user.message",
								content: [{ type: "text", text }],
							})),
						},
					})
					expect(res.status).toBe(200)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("serves an OpenAPI document for the declared routes and ISO timestamps on resources", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "unused", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const spec = openApiDocument<{
						paths: Record<
							string,
							Record<
								string,
								{ readonly responses?: Record<string, { readonly description?: string }> }
							>
						>
					}>()
					expect(Object.keys(spec.paths).toSorted()).toEqual([
						"/.well-known/jwks.json",
						"/connect/callback/{issuer}",
						"/connect/{token}",
						"/health",
						"/v1/activity",
						"/v1/activity/export",
						"/v1/agents",
						"/v1/agents/by-key/{key}",
						"/v1/agents/{agent_id}",
						"/v1/agents/{agent_id}/archive",
						"/v1/agents/{agent_id}/eval_suggestions",
						"/v1/agents/{agent_id}/experiment",
						"/v1/agents/{agent_id}/instruction_suggestions",
						"/v1/agents/{agent_id}/instruction_suggestions/test",
						"/v1/agents/{agent_id}/message",
						"/v1/agents/{agent_id}/profiles",
						"/v1/agents/{agent_id}/profiles/{name}",
						"/v1/agents/{agent_id}/publish",
						"/v1/agents/{agent_id}/rollback",
						"/v1/agents/{agent_id}/versions",
						"/v1/api_keys",
						"/v1/api_keys/{api_key_id}",
						"/v1/api_keys/{api_key_id}/archive",
						"/v1/artifacts",
						"/v1/artifacts/{artifact_id}",
						"/v1/artifacts/{artifact_id}/download",
						"/v1/artifacts/{artifact_id}/links",
						"/v1/artifacts/{artifact_id}/skill",
						"/v1/artifacts/{artifact_id}/versions",
						"/v1/artifacts/{artifact_id}/versions/{version}",
						"/v1/artifacts/{artifact_id}/versions/{version}/content",
						"/v1/artifacts/{artifact_id}/versions/{version}/file",
						"/v1/audit",
						"/v1/audit/export",
						"/v1/audit/verify",
						"/v1/auth/verify",
						"/v1/automation_runs",
						"/v1/automation_runs/{automation_run_id}",
						"/v1/automation_runs/{automation_run_id}/approval",
						"/v1/automation_runs/{automation_run_id}/cancel",
						"/v1/automation_runs/{automation_run_id}/delivery",
						"/v1/automation_runs/{automation_run_id}/recover",
						"/v1/automation_runs/{automation_run_id}/rerun",
						"/v1/automation_runs/{automation_run_id}/resume",
						"/v1/automation_runs/{automation_run_id}/signal_token",
						"/v1/automation_runs/{automation_run_id}/steps/{node}/batch_items",
						"/v1/automation_runs/{automation_run_id}/steps/{node}/feedback",
						"/v1/automation_runs/{automation_run_id}/steps/{position}/output",
						"/v1/automations",
						"/v1/automations/test",
						"/v1/automations/test_tools",
						"/v1/automations/{automation_id}",
						"/v1/automations/{automation_id}/archive",
						"/v1/automations/{automation_id}/draft",
						"/v1/automations/{automation_id}/draft/discard",
						"/v1/automations/{automation_id}/draft/publish",
						"/v1/automations/{automation_id}/draft/restore",
						"/v1/automations/{automation_id}/nodes/{node}/calibration",
						"/v1/automations/{automation_id}/nodes/{node}/feedback",
						"/v1/automations/{automation_id}/pause",
						"/v1/automations/{automation_id}/run",
						"/v1/automations/{automation_id}/run_with_input",
						"/v1/automations/{automation_id}/runs",
						"/v1/automations/{automation_id}/runs/{run}",
						"/v1/automations/{automation_id}/sample",
						"/v1/automations/{automation_id}/state",
						"/v1/automations/{automation_id}/unpause",
						"/v1/automations/{automation_id}/versions/{revision}",
						"/v1/budgets",
						"/v1/budgets/{budget_id}",
						"/v1/budgets/{budget_id}/archive",
						"/v1/budgets/{budget_id}/pause",
						"/v1/budgets/{budget_id}/resume",
						"/v1/capabilities",
						"/v1/catalog_entries",
						"/v1/catalog_entries/{catalog_entry_id}",
						"/v1/catalog_entries/{catalog_entry_id}/openapi_document",
						"/v1/coding_tasks",
						"/v1/coding_tasks/{session_id}",
						"/v1/coding_tasks/{session_id}/artifacts",
						"/v1/custody/rewrap",
						"/v1/decisions",
						"/v1/environments",
						"/v1/environments/import-dockerfile",
						"/v1/environments/{environment_id}",
						"/v1/environments/{environment_id}/archive",
						"/v1/environments/{environment_id}/rebuild",
						"/v1/environments/{environment_id}/runner_key",
						"/v1/environments/{environment_id}/sessions/{session_id}/egress",
						"/v1/environments/{environment_id}/work/heartbeat",
						"/v1/environments/{environment_id}/work/lease",
						"/v1/environments/{environment_id}/work/{item_id}/output",
						"/v1/environments/{environment_id}/work/{item_id}/result",
						"/v1/environments/{environment_id}/work/{item_id}/stdin",
						"/v1/eval_runs",
						"/v1/eval_runs/{eval_run_id}",
						"/v1/eval_runs/{eval_run_id}/compare",
						"/v1/eval_sets",
						"/v1/eval_sets/{eval_set_id}",
						"/v1/eval_sets/{eval_set_id}/runs",
						"/v1/files",
						"/v1/files/uploads",
						"/v1/files/{file_id}",
						"/v1/files/{file_id}/complete",
						"/v1/files/{file_id}/content",
						"/v1/files/{file_id}/download",
						"/v1/files/{file_id}/links",
						"/v1/files/{file_id}/parts/{part_number}",
						"/v1/files/{file_id}/upload",
						"/v1/goals",
						"/v1/goals/{goal_id}",
						"/v1/goals/{goal_id}/rate",
						"/v1/history_stores/{history_store_id}",
						"/v1/history_stores/{history_store_id}/read",
						"/v1/history_stores/{history_store_id}/search",
						"/v1/inbound_bindings",
						"/v1/inbound_bindings/mcp_events",
						"/v1/inbound_bindings/mcp_events/profiles",
						"/v1/inbound_bindings/mcp_events/subscriptions",
						"/v1/inbound_bindings/mcp_events/subscriptions/{binding_id}",
						"/v1/inbound_bindings/{binding_id}",
						"/v1/inbound_bindings/{binding_id}/confirm",
						"/v1/inbound_bindings/{binding_id}/setup",
						"/v1/inbound_bindings/{binding_id}/signing_secret",
						"/v1/inbound_bindings/{binding_id}/subscription",
						"/v1/inbound_channels",
						"/v1/inbound_channels/{channel_id}",
						"/v1/inbound_channels/{channel_id}/conversations",
						"/v1/inbound_channels/{channel_id}/conversations/{conversation_id}/messages",
						"/v1/inbound_channels/{channel_id}/events",
						"/v1/inbound_channels/{channel_id}/identities",
						"/v1/inbound_channels/{channel_id}/identities/{identity_id}",
						"/v1/inbound_channels/{channel_id}/pairing_codes",
						"/v1/inbound_channels/{channel_id}/test",
						"/v1/incoming/{binding_id}",
						"/v1/incoming/{binding_id}/{kind}/{nonce}",
						"/v1/invites/accept",
						"/v1/issues",
						"/v1/issues/{issue_id}",
						"/v1/memory_stores",
						"/v1/memory_stores/{memory_store_id}",
						"/v1/memory_stores/{memory_store_id}/archive",
						"/v1/memory_stores/{memory_store_id}/memories",
						"/v1/memory_stores/{memory_store_id}/memories/{memory_id}",
						"/v1/memory_stores/{memory_store_id}/memories/{memory_id}/redact",
						"/v1/memory_stores/{memory_store_id}/memories/{memory_id}/versions",
						"/v1/memory_stores/{memory_store_id}/memories/{memory_id}/versions/{version_id}",
						"/v1/models",
						"/v1/models/{model_id}",
						"/v1/oauth_clients",
						"/v1/oauth_clients/{oauth_client_id}",
						"/v1/otel_exporters",
						"/v1/otel_exporters/{exporter_id}",
						"/v1/otel_exporters/{exporter_id}/test",
						"/v1/people",
						"/v1/provider_credentials",
						"/v1/provider_credentials/{credential_id}",
						"/v1/runs",
						"/v1/runs/batch",
						"/v1/sessions",
						"/v1/sessions/{session_id}",
						"/v1/sessions/{session_id}/archive",
						"/v1/sessions/{session_id}/browser/live_view",
						"/v1/sessions/{session_id}/commands",
						"/v1/sessions/{session_id}/compact",
						"/v1/sessions/{session_id}/events",
						"/v1/sessions/{session_id}/events/stream",
						"/v1/sessions/{session_id}/fork",
						"/v1/sessions/{session_id}/import-history",
						"/v1/sessions/{session_id}/inputs",
						"/v1/sessions/{session_id}/inputs/{input_id}",
						"/v1/sessions/{session_id}/inputs/{input_id}/steer",
						"/v1/sessions/{session_id}/outputs",
						"/v1/sessions/{session_id}/outputs/history",
						"/v1/sessions/{session_id}/processes",
						"/v1/sessions/{session_id}/processes/{process_id}/output",
						"/v1/sessions/{session_id}/processes/{process_id}/stop",
						"/v1/sessions/{session_id}/replay",
						"/v1/sessions/{session_id}/reset-context",
						"/v1/sessions/{session_id}/resources",
						"/v1/sessions/{session_id}/resources/{resource_id}",
						"/v1/sessions/{session_id}/runs",
						"/v1/sessions/{session_id}/runs/{run_id}",
						"/v1/sessions/{session_id}/runs/{run_id}/diff",
						"/v1/sessions/{session_id}/runtime",
						"/v1/sessions/{session_id}/token",
						"/v1/sessions/{session_id}/token/revoke",
						"/v1/sessions/{session_id}/tool_callbacks/{custom_tool_use_id}",
						"/v1/sessions/{session_id}/turns/{turn}/trace",
						"/v1/sessions/{session_id}/usage",
						"/v1/sessions/{session_id}/usage/requests",
						"/v1/sessions/{session_id}/workspace/commits",
						"/v1/sessions/{session_id}/workspace/files",
						"/v1/sessions/{session_id}/workspace/files/content",
						"/v1/sessions/{session_id}/workspace/files/move",
						"/v1/sessions/{session_id}/workspace/files/raw",
						"/v1/sessions/{session_id}/workspace/restore",
						"/v1/sessions/{session_id}/workspace/search",
						"/v1/usage",
						"/v1/usage/series",
						"/v1/vaults",
						"/v1/vaults/{vault_id}",
						"/v1/vaults/{vault_id}/archive",
						"/v1/vaults/{vault_id}/catalog_credentials",
						"/v1/vaults/{vault_id}/connect_sessions",
						"/v1/vaults/{vault_id}/credentials",
						"/v1/vaults/{vault_id}/credentials/{credential_id}",
						"/v1/vaults/{vault_id}/credentials/{credential_id}/archive",
						"/v1/vaults/{vault_id}/tool_calls",
						"/v1/webhooks",
						"/v1/webhooks/{webhook_id}",
						"/v1/webhooks/{webhook_id}/deliveries",
						"/v1/webhooks/{webhook_id}/deliveries/{delivery_id}",
						"/v1/webhooks/{webhook_id}/deliveries/{delivery_id}/redeliver",
						"/v1/webhooks/{webhook_id}/pause",
						"/v1/webhooks/{webhook_id}/resume",
						"/v1/webhooks/{webhook_id}/rotate_secret",
						"/v1/webhooks/{webhook_id}/test",
						"/v1/workspaces",
						"/v1/workspaces/{workspace_id}",
						"/v1/workspaces/{workspace_id}/archive",
						"/v1/workspaces/{workspace_id}/invites",
						"/v1/workspaces/{workspace_id}/invites/{invite_id}",
						"/v1/workspaces/{workspace_id}/members",
						"/v1/workspaces/{workspace_id}/members/sync",
						"/v1/workspaces/{workspace_id}/members/{member_id}",
						"/v1/workspaces/{workspace_id}/restore",
					])
					const streamGet = spec.paths["/v1/sessions/{session_id}/events/stream"]?.["get"]
					expect(Object.keys(streamGet?.responses ?? {})).toEqual(
						expect.arrayContaining(["200", "204"]),
					)
					const agentsPost = spec.paths["/v1/agents"]?.["post"]
					expect(Object.keys(agentsPost?.responses ?? {})).toEqual(expect.arrayContaining(["415"]))

					const unsupportedRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/agents",
						headers: { ...AUTH_HEADERS, "content-type": "text/plain" },
						body: { name: "Agent", model: "gpt-4o-mini" },
					})
					expect(unsupportedRes.status).toBe(415)
					expect(unsupportedRes.headers.get("content-type")).toContain("application/json")
					const unsupportedBody = (yield* Effect.promise(() => unsupportedRes.json())) as {
						type: string
						error: { type: string; message: string }
					}
					expect(unsupportedBody.type).toBe("error")
					expect(unsupportedBody.error.type).toBe("unsupported_media_type")
					expect(unsupportedBody.error.message).toContain("text/plain")

					const agentRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/agents",
						headers: AUTH_HEADERS,
						body: { name: "Agent", model: "gpt-4o-mini" },
					})
					const agent = (yield* Effect.promise(() => agentRes.json())) as {
						readonly created_at: string
						readonly archived_at: string | null
					}
					expect(agent.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/)
					expect(agent.archived_at).toBeNull()
					expect("current_version_id" in agent).toBe(false)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("documents a refused media type and body size wherever a route reads JSON", () => {
		const spec = openApiDocument<{
			readonly paths: Record<
				string,
				Record<
					string,
					{
						readonly requestBody?: {
							readonly content: Record<string, { readonly schema?: { readonly type?: string } }>
						}
						readonly responses: Record<string, { readonly description: string }>
					}
				>
			>
		}>()
		const undocumented = Object.entries(spec.paths).flatMap(([path, methods]) =>
			Object.entries(methods).flatMap(([method, { requestBody, responses }]) =>
				requestBody?.content["application/json"] === undefined
					? []
					: ["413", "415"].flatMap((status) =>
							responses[status] === undefined ? [`${method} ${path} ${status}`] : [],
						),
			),
		)
		// A provider's delivery is read as raw bytes, whatever its media type.
		expect(undocumented).toEqual(["post /v1/incoming/{binding_id} 415"])
	})

	it("documents a file download under any media type", () => {
		const spec = openApiDocument<{
			readonly paths: Record<
				string,
				{
					readonly get?: {
						readonly responses: Record<
							string,
							{
								readonly content?: Record<string, { readonly schema: { readonly type: string } }>
							}
						>
					}
				}
			>
		}>()
		for (const path of [
			"/v1/files/{file_id}/content",
			"/v1/files/{file_id}/download",
			"/v1/artifacts/{artifact_id}/download",
			"/v1/artifacts/{artifact_id}/versions/{version}/content",
			"/v1/sessions/{session_id}/workspace/files/raw",
		]) {
			const responses = spec.paths[path]?.get?.responses
			expect(Object.keys(responses?.["200"]?.content ?? {}), path).toEqual(["*/*"])
			expect(Object.keys(responses?.["206"]?.content ?? {}), path).toEqual(["*/*"])
		}
	})

	it("describes the SessionEvent union in /openapi.json for list and SSE endpoints", () => {
		type JsonSchemaNode = {
			readonly $ref?: string
			readonly type?: string
			readonly enum?: ReadonlyArray<unknown>
			readonly properties?: Record<string, JsonSchemaNode>
			readonly required?: ReadonlyArray<string>
			readonly additionalProperties?: boolean
			readonly items?: JsonSchemaNode
			readonly anyOf?: ReadonlyArray<JsonSchemaNode>
			readonly contentMediaType?: string
			readonly contentSchema?: JsonSchemaNode
		}
		const spec = openApiDocument<{
			readonly paths: Record<
				string,
				{
					readonly get?: {
						readonly responses?: Record<
							string,
							{
								readonly content?: Record<
									string,
									{
										readonly schema?: JsonSchemaNode
										readonly "x-effect-stream"?: { readonly encoding?: string }
									}
								>
							}
						>
					}
				}
			>
			readonly components?: { readonly schemas?: Record<string, JsonSchemaNode> }
		}>(["SessionEvent", "SessionEventPreview"])
		const schemas = spec.components?.schemas ?? {}
		const resolve = (node: JsonSchemaNode | undefined): JsonSchemaNode | undefined => {
			if (node?.$ref === undefined) {
				return node
			}
			const name = node.$ref.replace(/^#\/components\/schemas\//, "")
			return schemas[name]
		}

		const listMedia =
			spec.paths["/v1/sessions/{session_id}/events"]?.get?.responses?.["200"]?.content?.[
				"application/json"
			]
		const listItemsRef = listMedia?.schema?.properties?.["data"]?.items
		expect(listItemsRef?.$ref).toBe("#/components/schemas/SessionEvent")

		const streamMedia =
			spec.paths["/v1/sessions/{session_id}/events/stream"]?.get?.responses?.["200"]?.content?.[
				"text/event-stream"
			]
		expect(streamMedia?.["x-effect-stream"]?.encoding).toBe("sse")
		const streamData = resolve(streamMedia?.schema?.properties?.["data"])
		expect(streamData?.type).toBe("string")
		expect(streamData?.contentMediaType).toBe("application/json")
		expect(streamData?.contentSchema?.anyOf).toEqual([
			{ $ref: "#/components/schemas/SessionEvent" },
			{ $ref: "#/components/schemas/SessionEventPreview" },
		])

		const sessionEventSchema = resolve(listItemsRef)
		const members = (sessionEventSchema?.anyOf ?? []).map((member) => resolve(member))
		const expectedTags = [...SessionEventTypes.value.literals]
		expect(members).toHaveLength(expectedTags.length)

		const byType = new Map<string, JsonSchemaNode>()
		for (const member of members) {
			expect(member?.type).toBe("object")
			expect(member?.additionalProperties).toBe(false)
			expect(member?.required).toEqual(expect.arrayContaining(["id", "seq", "type", "created_at"]))
			const typeEnum = member?.properties?.["type"]?.enum
			expect(typeEnum).toHaveLength(1)
			byType.set(String(typeEnum?.[0]), member!)
		}
		expect([...byType.keys()].toSorted()).toEqual(expectedTags.toSorted())

		const envelope = ["created_at", "id", "processed_at", "seq", "type"]
		const fieldsByType = {
			"system.message": ["content"],
			"user.message": ["content", "actor", "traceparent", "imported"],
			"user.interrupt": ["actor"],
			"user.message_cancelled": ["cancelled_event_id"],
			"user.message_steered": ["steered_event_id", "turn"],
			"user.message_requeued": ["requeued_event_id", "turn"],
			"user.tool_confirmation": ["actor", "tool_use_id", "result", "deny_message"],
			"user.custom_tool_result": ["actor", "custom_tool_use_id", "content", "is_error"],
			"agent.tool_use": ["tool_use_id", "name", "tool_kind", "input", "truncated", "subagent_id"],
			"agent.tool_result": [
				"tool_use_id",
				"content",
				"is_error",
				"rejected",
				"truncated",
				"unconfirmed",
				"machine",
				"subagent_id",
				"subagent_session_id",
			],
			"agent.mcp_tool_use": [
				"tool_use_id",
				"mcp_server_name",
				"name",
				"input",
				"evaluated_permission",
				"approval_summary",
				"expires_at",
				"truncated",
				"subagent_id",
				"tool_title",
				"tool_annotations",
				"permission_source",
				"permission_rule",
			],
			"agent.mcp_tool_result": [
				"tool_use_id",
				"mcp_tool_use_id",
				"content",
				"is_error",
				"rejected",
				"truncated",
				"unconfirmed",
				"subagent_id",
			],
			"agent.custom_tool_use": [
				"tool_use_id",
				"name",
				"input",
				"mcp_server_name",
				"expires_at",
				"subagent_id",
			],
			"agent.message": ["content", "truncated", "imported"],
			"agent.thinking": ["content"],
			"span.model_request_start": ["model_request_start_id"],
			"span.model_request_end": [
				"is_error",
				"model_request_start_id",
				"model_usage",
				"start_event_id",
			],
			"session.status_running": ["turn"],
			"session.status_idle": [
				"budget_stop",
				"cancelled_event_ids",
				"context",
				"cost",
				"interrupted",
				"output_grade",
				"stop_details",
				"stop_reason",
				"turn",
				"usage",
			],
			"session.error": ["error"],
			"session.subagent_idle": [
				"subagent_session_id",
				"subagent_stop_reason",
				"subagent_turn",
				"subagent_usage",
			],
			"session.machine_used": ["machine", "reason"],
			"session.status_terminated": ["cancelled_event_ids"],
			"session.archived": [],
			"session.model_fallback": ["error_type", "from", "to"],
			"session.agent_updated": ["from_version", "removed_resources", "to_version"],
			"session.status_queued": ["position", "reason", "turn"],
		}
		expect(Object.keys(fieldsByType).toSorted()).toEqual(expectedTags.toSorted())
		for (const [type, fields] of Object.entries(fieldsByType)) {
			expect(Object.keys(byType.get(type)?.properties ?? {}).toSorted()).toEqual(
				[...envelope, ...fields].toSorted(),
			)
			expect(byType.get(type)?.required).toContain("processed_at")
			if (fields.some((field) => field === "subagent_id")) {
				expect(resolve(byType.get(type)?.properties?.["subagent_id"])?.type).toBe("string")
				expect(byType.get(type)?.required).not.toContain("subagent_id")
			}
		}
		for (const type of ["agent.tool_result", "agent.mcp_tool_result"]) {
			const toolResult = byType.get(type)
			expect(toolResult?.properties?.["unconfirmed"]).toMatchObject({
				type: "boolean",
				enum: [true],
			})
			expect(toolResult?.required).not.toContain("unconfirmed")
		}
		expect(byType.get("agent.message")?.required?.toSorted()).toEqual([
			"content",
			"created_at",
			"id",
			"processed_at",
			"seq",
			"type",
		])
	})

	it("declares HTTP error codes in the shared registry", async () => {
		const directory = new URL("../src/Http/", import.meta.url)
		const handlers = (await readdir(directory)).filter((name) => name.endsWith(".ts"))
		const violations = await Promise.all(
			handlers.map(async (name) => ({
				name,
				source: await readFile(new URL(name, directory), "utf8"),
			})),
		)
		expect(
			violations.filter(({ source }) => /\bcode:\s*["'`]/u.test(source)).map(({ name }) => name),
		).toEqual([])
	})

	it("maps every error envelope to its numeric HTTP status and rejects empty request IDs", () => {
		const requestId = RequestId.make("req_test_status_map")
		for (const status of [400, 401, 404, 409, 413, 415, 429, 500, 503] as const) {
			const envelope = apiError(status, "message", requestId)
			expect(statusOf(envelope)).toBe(status)
			expect(envelope.request_id).toBe(requestId)
		}
		expect(() => RequestId.make("")).toThrow(/Schema validation failed/)
		expect(
			toApiError(
				{ type: "error", error: { type: "conflict_error", message: "Conflict." } },
				requestId,
			),
		).toEqual({
			type: "error",
			error: { type: "conflict_error", message: "Conflict." },
			request_id: requestId,
		})
		expect(
			toApiError(
				{
					type: "error",
					error: { type: "conflict_error", message: "Conflict." },
					request_id: "req_stale_other_request",
					accepted: [{ id: "evt_1" }],
					failed_index: 1,
					unconfirmed_index: 2,
				},
				requestId,
			),
		).toEqual({
			type: "error",
			error: { type: "conflict_error", message: "Conflict." },
			request_id: requestId,
			accepted: [{ id: "evt_1" }],
			failed_index: 1,
			unconfirmed_index: 2,
		})
		const nullProtoEnvelope: unknown = Object.assign(Object.create(null), {
			type: "error",
			error: { type: "unsupported_error_type", message: "Nope." },
		})
		for (const unsupported of [
			apiError(401, "Invalid API key.", requestId),
			{ type: "error", error: null, accepted: [{ id: "evt_1" }] },
			{ type: "error", error: { type: "unsupported_error_type", message: "Nope." } },
			{ type: "error", error: { type: "conflict_error", message: 123 } },
			{ type: "error", error: { type: "conflict_error", message: "Bad.", code: "unknown" } },
			{
				type: "error",
				error: { type: "conflict_error", message: "Bad." },
				failed_index: Number.NaN,
			},
			{
				type: "error",
				error: { type: "conflict_error", message: "Bad." },
				failed_index: Number.POSITIVE_INFINITY,
			},
			{
				type: "error",
				error: { type: "conflict_error", message: "Bad." },
				unconfirmed_index: Number.NEGATIVE_INFINITY,
			},
			nullProtoEnvelope,
			{
				constructor: null,
				type: "error",
				error: { type: "unsupported_error_type", message: "Nope." },
			},
			Object.create(null),
		]) {
			expect(toApiError(unsupported, requestId)).toEqual({
				type: "error",
				error: { type: "internal_error", message: "Internal server error." },
				request_id: requestId,
			})
		}
	})

	it("routes stored resource IDs according to each resource's advertised ID schema", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const tenants = yield* TenantClient
					const tenant = tenants.forTenant(DEFAULT_WORKSPACE_ID)
					const runner = yield* SessionRunner
					const { fetch: apiFetch } = yield* makeApiHandler

					const longAgentId = AgentId.make(`agent_${"a".repeat(MAX_IDENTIFIER_LENGTH - 6)}`)
					const extraLongAgentId = AgentId.make(`agent_${"b".repeat(MAX_IDENTIFIER_LENGTH + 20)}`)
					const longEnvId = EnvironmentId.make(`env_${"e".repeat(120)}`)
					const extraLongEnvId = EnvironmentId.make(`env_${"f".repeat(MAX_IDENTIFIER_LENGTH + 20)}`)
					const longSessionId = SessionId.make(`sess_${"s".repeat(MAX_IDENTIFIER_LENGTH - 5)}`)
					expect(longAgentId.length).toBe(MAX_IDENTIFIER_LENGTH)
					expect(extraLongAgentId.length).toBeGreaterThan(MAX_IDENTIFIER_LENGTH)
					expect(extraLongEnvId.length).toBeGreaterThan(MAX_IDENTIFIER_LENGTH)
					expect(longSessionId.length).toBe(MAX_IDENTIFIER_LENGTH)

					for (const [agentId, versionId] of [
						[longAgentId, "aver_long_1"],
						[extraLongAgentId, "aver_extra_long_1"],
					] as const) {
						yield* tenant.createAgentV2({
							id: agentId,
							workspace_id: DEFAULT_WORKSPACE_ID,
							version_id: versionId,
							name: "Long ID Agent",
							harness: "pi",
							replies_only: false,
							model_id: "gpt-4o-mini",
							provider_credential_id: "",
							model_effort: "",
							has_system: false,
							system: "",
							has_description: false,
							description: "",
							mcp_servers: "[]",
							tools: "[]",
							skills: "[]",
							skill_history: "[]",
							subagents: "",
							metadata_json: "{}",
						})
						yield* tenants.directory.registerAgentDirectory(agentId, DEFAULT_WORKSPACE_ID)
					}

					for (const envId of [longEnvId, extraLongEnvId]) {
						yield* tenant.createEnvironmentV2({
							id: envId,
							workspace_id: DEFAULT_WORKSPACE_ID,
							name: "Long ID Env",
							description: null,
							config_json: JSON.stringify({ type: "cloud", networking: { type: "unrestricted" } }),
							metadata_json: "{}",
						})
						yield* tenants.directory.registerEnvironmentDirectory(envId, DEFAULT_WORKSPACE_ID)
					}

					yield* runner.openSession({
						session_id: longSessionId,
						workspace_id: DEFAULT_WORKSPACE_ID,
						agent_id: longAgentId,
						agent_version: 1,
						environment_id: longEnvId,
						harness: "pi",
						agent_default_model_spend_limit_micro_usd: null,
						model: "gpt-4o-mini",
						title: "Long ID Session",
						metadata_json: "{}",
						resources: [],
						mcp_server_credentials: [],
						machine_credentials: [],
						vault_ids: [],
					})

					for (const agentId of [longAgentId, extraLongAgentId]) {
						expect(
							(yield* sendRequest(apiFetch, {
								method: "GET",
								path: `/v1/agents/${agentId}`,
								headers: AUTH_HEADERS,
							})).status,
						).toBe(200)
						expect(
							(yield* sendRequest(apiFetch, {
								method: "POST",
								path: `/v1/agents/${agentId}`,
								headers: AUTH_HEADERS,
								body: { version: 1, name: "Updated Long ID Agent" },
							})).status,
						).toBe(200)
					}

					for (const envId of [longEnvId, extraLongEnvId]) {
						expect(
							(yield* sendRequest(apiFetch, {
								method: "GET",
								path: `/v1/environments/${envId}`,
								headers: AUTH_HEADERS,
							})).status,
						).toBe(200)
					}

					const getSession = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${longSessionId}`,
						headers: AUTH_HEADERS,
					})
					expect(getSession.status).toBe(200)

					const oversizedSession = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${"s".repeat(MAX_IDENTIFIER_LENGTH + 1)}`,
						headers: AUTH_HEADERS,
					})
					expect(oversizedSession.status).toBe(400)
					expect(yield* Effect.promise(() => oversizedSession.json())).toMatchObject({
						type: "error",
						error: { type: "invalid_request_error" },
					})
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("reports response encoding failures as generic 500 internal_error instead of 400", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const realTenants = yield* TenantClient
					let broken = false
					const brokenTenants: TenantClientService = {
						...realTenants,
						forTenant: (tenantId) => {
							const stub = realTenants.forTenant(tenantId)
							return {
								...stub,
								getAgentV2: (id) =>
									Effect.map(stub.getAgentV2(id), (record) =>
										broken && record !== null ? { ...record, version: 0 } : record,
									),
							}
						},
					}

					const { fetch: apiFetch } = yield* makeApiHandler.pipe(
						Effect.provideService(TenantClient, brokenTenants),
					)
					const createdRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/agents",
						headers: AUTH_HEADERS,
						body: { name: "Broken", model: "gpt-4o-mini" },
					})
					expect(createdRes.status).toBe(201)
					const created = (yield* Effect.promise(() => createdRes.json())) as { id: string }
					broken = true
					const res = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/agents/${created.id}`,
						headers: AUTH_HEADERS,
					})
					expect(res.status).toBe(500)
					const body = (yield* Effect.promise(() => res.json())) as {
						type: string
						error: { type: string; message: string }
						request_id: string
					}
					expect(body).toEqual({
						type: "error",
						error: {
							type: "internal_error",
							message: "Internal server error.",
						},
						request_id: res.headers.get(REQUEST_ID_HEADER),
					})
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("answers a call to an object still on the release before, which lacks the method, with a retryable 503", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const realTenants = yield* TenantClient
					const olderTenants: TenantClientService = {
						...realTenants,
						forTenant: (tenantId) => ({
							...realTenants.forTenant(tenantId),
							getAgentV2: () =>
								orDieObjectUpdating(
									Effect.die(
										new Error("RPC call failed", {
											cause: new TypeError(
												'The RPC receiver does not implement the method "getAgentV2".',
											),
										}),
									),
								),
						}),
					}
					const { fetch: apiFetch } = yield* makeApiHandler.pipe(
						Effect.provideService(TenantClient, olderTenants),
					)
					const res = yield* sendRequest(apiFetch, {
						method: "GET",
						path: "/v1/agents/agent_skewed",
						headers: AUTH_HEADERS,
					})
					expect(res.status).toBe(503)
					expect(res.headers.get("x-should-retry")).toBe("true")
					expect(res.headers.get("retry-after")).toBe("10")
					expect(yield* Effect.promise(() => res.json())).toEqual({
						type: "error",
						error: {
							type: "service_unavailable",
							message: "The service is updating to a new release. Retry shortly.",
						},
						request_id: res.headers.get(REQUEST_ID_HEADER),
					})
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("answers a read whose object the platform lost with a 503, and logs what happened", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 1, 1),
		)
		const logged: Array<string> = []
		const captureLogger = Logger.layer([
			Logger.make(({ message, cause, fiber }) => {
				const { platform_marks } = fiber.getRef(References.CurrentLogAnnotations)
				logged.push(`${inspect(message)} [${platform_marks}] ${Cause.pretty(cause)}`)
			}),
		])
		const own = new Error("mistake of our own")
		const lost = Object.assign(new Error("lost by the platform"), { retryable: true })
		const busy = Object.assign(new Error("too much queued"), { overloaded: true, retryable: true })
		const reset = Object.assign(new Error("object was reset"), {
			durableObjectReset: true,
			remote: true,
		})
		const calls = [
			{ method: "GET", cause: lost, status: 503, advice: "true", marks: "retryable" },
			{ method: "HEAD", cause: lost, status: 503, advice: "true", marks: "retryable" },
			{ method: "GET", cause: busy, status: 503, advice: "false", marks: "retryable, overloaded" },
			{ method: "POST", cause: lost, status: 500, advice: null, marks: "retryable" },
			{
				method: "GET",
				cause: reset,
				status: 500,
				advice: null,
				marks: "remote, durableObjectReset",
			},
			{ method: "GET", cause: own, status: 500, advice: null, marks: "none" },
		]
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const tenants = yield* TenantClient
					for (const { method, cause, status, advice, marks } of calls) {
						const fail = () =>
							orDieObjectUpdating(Effect.fail(new RpcCallError({ method: "getAgentV2", cause })))
						const { fetch: apiFetch } = yield* makeApiHandler.pipe(
							Effect.provideService(TenantClient, {
								...tenants,
								forTenant: (id) => ({ ...tenants.forTenant(id), getAgentV2: fail }),
							}),
						)
						logged.length = 0
						const res = yield* sendRequest(apiFetch, {
							method,
							path: "/v1/agents/agent_lost",
							headers: AUTH_HEADERS,
							...(method === "POST" ? { body: { name: "Renamed" } } : {}),
						})
						expect([method, cause.message, res.status, res.headers.get("x-should-retry")]).toEqual([
							method,
							cause.message,
							status,
							advice,
						])
						expect(logged.join("\n")).toContain(cause.message)
						expect(logged.join("\n")).toContain(`[${marks}]`)
						expect(logged.join("\n").includes("Unhandled API failure")).toBe(status === 500)
					}
				}).pipe(Effect.scoped, Effect.provide([layer, captureLogger])),
			)
		} finally {
			await closeAll()
		}
	})

	it("treats leading double-slash request targets as paths instead of authorities", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler

					const doubleSlash = yield* sendRequest(apiFetch, {
						method: "GET",
						path: "//",
						headers: AUTH_HEADERS,
					})
					expect(doubleSlash.status).toBe(404)
					expect(yield* Effect.promise(() => doubleSlash.json())).toEqual({
						type: "error",
						error: {
							type: "not_found_error",
							message: "Route GET // not found.",
							code: "route_not_found",
						},
						request_id: doubleSlash.headers.get(REQUEST_ID_HEADER),
					})

					const authorityLike = yield* sendRequest(apiFetch, {
						method: "GET",
						path: "//evil.example/v1/unknown?x=1",
						headers: AUTH_HEADERS,
					})
					expect(authorityLike.status).toBe(404)
					expect(yield* Effect.promise(() => authorityLike.json())).toEqual({
						type: "error",
						error: {
							type: "not_found_error",
							message: "Route GET //evil.example/v1/unknown not found.",
							code: "route_not_found",
						},
						request_id: authorityLike.headers.get(REQUEST_ID_HEADER),
					})
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("ties the router layer lifetime to the caller's Scope across requests and runs finalizers on close", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const handlerScope = yield* Scope.make()
					expect(handlerScope.state._tag).toBe("Empty")

					const { fetch: apiFetch } = yield* makeApiHandler.pipe(Scope.provide(handlerScope))

					expect(handlerScope.state._tag).toBe("Open")

					const first = yield* sendRequest(apiFetch, { method: "GET", path: "/health" })
					expect(first.status).toBe(200)
					expect(handlerScope.state._tag).toBe("Open")

					const second = yield* sendRequest(apiFetch, { method: "GET", path: "/health" })
					expect(second.status).toBe(200)
					expect(handlerScope.state._tag).toBe("Open")

					yield* Scope.close(handlerScope, Exit.void)
					expect(handlerScope.state._tag).toBe("Closed")
				}).pipe(Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("sets Cache-Control: no-store on protected responses without altering /health", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const apiKeyHeaders = { "x-api-key": TEST_API_KEY }

					const healthRes = yield* sendRequest(apiFetch, { method: "GET", path: "/health" })
					expect(healthRes.status).toBe(200)
					expect(healthRes.headers.get("cache-control")).toBeNull()

					const agentRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/agents",
						headers: apiKeyHeaders,
						body: { name: "Cache Test Agent", model: "gpt-4o-mini" },
					})
					expect(agentRes.headers.get("cache-control")).toBe("no-store")
					const agent = (yield* Effect.promise(() => agentRes.json())) as { id: string }

					const getAgentRes = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/agents/${agent.id}`,
						headers: apiKeyHeaders,
					})
					expect(getAgentRes.status).toBe(200)
					expect(getAgentRes.headers.get("cache-control")).toBe("no-store")

					const envRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/environments",
						headers: apiKeyHeaders,
						body: { name: "Cache Test Env" },
					})
					const env = (yield* Effect.promise(() => envRes.json())) as { id: string }

					const getEnvRes = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/environments/${env.id}`,
						headers: apiKeyHeaders,
					})
					expect(getEnvRes.status).toBe(200)
					expect(getEnvRes.headers.get("cache-control")).toBe("no-store")

					const sessRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/sessions",
						headers: apiKeyHeaders,
						body: { agent: agent.id, environment_id: env.id },
					})
					const session = (yield* Effect.promise(() => sessRes.json())) as { id: string }

					const getSessRes = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${session.id}`,
						headers: apiKeyHeaders,
					})
					expect(getSessRes.status).toBe(200)
					expect(getSessRes.headers.get("cache-control")).toBe("no-store")

					const listEventsRes = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${session.id}/events`,
						headers: apiKeyHeaders,
					})
					expect(listEventsRes.status).toBe(200)
					expect(listEventsRes.headers.get("cache-control")).toBe("no-store")

					const streamRes = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${session.id}/events/stream`,
						headers: apiKeyHeaders,
					})
					expect(streamRes.status).toBe(200)
					expect(streamRes.headers.get("cache-control")).toContain("no-store")
					yield* Effect.promise(() => streamRes.body?.cancel() ?? Promise.resolve())
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("returns a unique request-id header on every response, echoes it in error bodies, documents it in the OpenAPI document, and ignores caller-supplied IDs", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const realTenants = yield* TenantClient
					let failMode: "none" | "defect" | "error" = "none"
					const flakyTenants: TenantClientService = {
						...realTenants,
						forTenant: (tenantId) => {
							const stub = realTenants.forTenant(tenantId)
							return {
								...stub,
								getAgentV2: (id) =>
									failMode === "defect"
										? Effect.die(new Error("simulated agent store crash"))
										: failMode === "error"
											? (Effect.fail({
													_tag: "SimulatedFailure",
													message: "simulated agent store failure",
												}) as unknown as ReturnType<typeof stub.getAgentV2>)
											: stub.getAgentV2(id),
							}
						},
					}

					const { fetch: apiFetch } = yield* makeApiHandler.pipe(
						Effect.provideService(TenantClient, flakyTenants),
					)

					const seenIds = new Set<string>()
					const expectRequestId = (res: Response): string => {
						const id = res.headers.get(REQUEST_ID_HEADER)
						expect(id).toMatch(/^req_[0-9a-f]{24}$/)
						expect(seenIds.has(id!)).toBe(false)
						seenIds.add(id!)
						return id!
					}

					const health1 = yield* sendRequest(apiFetch, {
						method: "GET",
						path: "/health",
						headers: { [REQUEST_ID_HEADER]: "req_caller_supplied", "x-request-id": "req_caller_x" },
					})
					expect(health1.status).toBe(200)
					const healthId1 = expectRequestId(health1)
					expect(healthId1).not.toBe("req_caller_supplied")
					expect(healthId1).not.toBe("req_caller_x")

					const health2 = yield* sendRequest(apiFetch, { method: "GET", path: "/health" })
					expect(health2.status).toBe(200)
					expectRequestId(health2)

					const spec = openApiDocument<{
						paths: Record<
							string,
							Record<
								string,
								{
									responses?: Record<
										string,
										{
											content?: {
												"application/json"?: {
													schema?: {
														properties?: { readonly request_id?: object }
														required?: ReadonlyArray<string>
													}
												}
											}
										}
									>
								}
							>
						>
					}>()
					const agentGetResponses = spec.paths["/v1/agents/{agent_id}"]?.get?.responses
					for (const status of ["400", "401", "404", "500"]) {
						const errorSchema = agentGetResponses?.[status]?.content?.["application/json"]?.schema
						expect(errorSchema?.properties).toHaveProperty("request_id")
						expect(errorSchema?.required).toContain("request_id")
					}

					const unauthedRes = yield* sendRequest(apiFetch, {
						method: "GET",
						path: "/v1/agents/agent_missing",
					})
					expect(unauthedRes.status).toBe(401)
					const unauthedId = expectRequestId(unauthedRes)
					const unauthedBody = (yield* Effect.promise(() => unauthedRes.json())) as {
						request_id: string
					}
					expect(unauthedBody.request_id).toBe(unauthedId)

					const missingRouteRes = yield* sendRequest(apiFetch, {
						method: "GET",
						path: "/v1/does-not-exist",
						headers: AUTH_HEADERS,
					})
					expect(missingRouteRes.status).toBe(404)
					const missingRouteId = expectRequestId(missingRouteRes)
					const missingRouteBody = (yield* Effect.promise(() => missingRouteRes.json())) as {
						request_id: string
					}
					expect(missingRouteBody.request_id).toBe(missingRouteId)

					const missingAgentRes = yield* sendRequest(apiFetch, {
						method: "GET",
						path: "/v1/agents/agent_missing",
						headers: AUTH_HEADERS,
					})
					expect(missingAgentRes.status).toBe(404)
					const missingAgentId = expectRequestId(missingAgentRes)
					const missingAgentBody = (yield* Effect.promise(() => missingAgentRes.json())) as {
						request_id: string
					}
					expect(missingAgentBody.request_id).toBe(missingAgentId)

					const badMediaRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/agents",
						headers: { ...AUTH_HEADERS, "content-type": "text/plain" },
						body: { name: "Agent", model: "gpt-4o-mini" },
					})
					expect(badMediaRes.status).toBe(415)
					const badMediaId = expectRequestId(badMediaRes)
					const badMediaBody = (yield* Effect.promise(() => badMediaRes.json())) as {
						request_id: string
					}
					expect(badMediaBody.request_id).toBe(badMediaId)

					const boomCreateRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/agents",
						headers: AUTH_HEADERS,
						body: { name: "Boom Agent", model: "gpt-4o-mini" },
					})
					expect(boomCreateRes.status).toBe(201)
					const boomAgent = (yield* Effect.promise(() => boomCreateRes.json())) as { id: string }

					failMode = "defect"
					const defectRes = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/agents/${boomAgent.id}`,
						headers: AUTH_HEADERS,
					})
					expect(defectRes.status).toBe(500)
					const defectId = expectRequestId(defectRes)
					const defectBody = (yield* Effect.promise(() => defectRes.json())) as {
						request_id: string
					}
					expect(defectBody.request_id).toBe(defectId)

					failMode = "error"
					const errorRes = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/agents/${boomAgent.id}`,
						headers: AUTH_HEADERS,
					})
					expect(errorRes.status).toBe(500)
					const errorId = expectRequestId(errorRes)
					const errorBody = (yield* Effect.promise(() => errorRes.json())) as {
						request_id: string
					}
					expect(errorBody.request_id).toBe(errorId)
					failMode = "none"

					const session = yield* createIdleSession(apiFetch)
					const streamRes = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${session.id}/events/stream`,
						headers: AUTH_HEADERS,
					})
					expect(streamRes.status).toBe(200)
					expect(streamRes.headers.get("content-type")).toContain("text/event-stream")
					expectRequestId(streamRes)
					yield* Effect.promise(() => streamRes.body?.cancel() ?? Promise.resolve())

					const archiveRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${session.id}/archive`,
						headers: AUTH_HEADERS,
					})
					expect(archiveRes.status).toBe(200)
					expectRequestId(archiveRes)

					const noContentRes = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${session.id}/events/stream?after=999`,
						headers: AUTH_HEADERS,
					})
					expect(noContentRes.status).toBe(204)
					expectRequestId(noContentRes)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("attaches the request_id annotation to every log line emitted while handling a request", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 1, 1),
		)
		const logs: Array<{
			readonly message: unknown
			readonly annotations: {
				readonly request_id?: unknown
				readonly service?: unknown
				readonly caller?: unknown
			}
		}> = []
		const captureLogger = Logger.layer([
			Logger.make(({ message, fiber }) => {
				logs.push({
					message,
					annotations: fiber.getRef(References.CurrentLogAnnotations),
				})
			}),
		])
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const realTenants = yield* TenantClient
					let mode:
						| "normal"
						| "router-defect"
						| "handler-error"
						| "conflict-without-request-id"
						| "conflict-with-stale-request-id" = "normal"
					const instrumentedTenants: TenantClientService = {
						...realTenants,
						forTenant: (tenantId) => {
							const stub = realTenants.forTenant(tenantId)
							return {
								...stub,
								getAgentV2: (id) => {
									if (mode === "router-defect") {
										return Effect.die(new Error("router defect"))
									}
									if (mode === "handler-error") {
										return Effect.fail({
											_tag: "SimulatedHandlerFailure",
											message: "handler error",
										}) as unknown as ReturnType<typeof stub.getAgentV2>
									}
									if (mode === "conflict-without-request-id") {
										return Effect.fail({
											type: "error",
											error: { type: "conflict_error", message: "Version conflict." },
										}) as unknown as ReturnType<typeof stub.getAgentV2>
									}
									if (mode === "conflict-with-stale-request-id") {
										return Effect.fail({
											type: "error",
											error: { type: "conflict_error", message: "Stale version conflict." },
											request_id: "req_stale_other_request",
										}) as unknown as ReturnType<typeof stub.getAgentV2>
									}
									return stub.getAgentV2(id)
								},
							}
						},
					}

					const { fetch: apiFetch } = yield* makeApiHandler.pipe(
						Effect.provideService(TenantClient, instrumentedTenants),
						Effect.annotateLogs({ service: "checkfu-api", request_id: "req_build_stale" }),
					)

					const targetCreateRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/agents",
						headers: AUTH_HEADERS,
						body: { name: "Instrumented Agent", model: "gpt-4o-mini" },
					})
					expect(targetCreateRes.status).toBe(201)
					const targetAgent = (yield* Effect.promise(() => targetCreateRes.json())) as {
						id: string
					}

					mode = "router-defect"
					logs.length = 0
					const routerCrash = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/agents/${targetAgent.id}`,
						headers: AUTH_HEADERS,
					})
					expect(routerCrash.status).toBe(500)
					const routerCrashId = routerCrash.headers.get(REQUEST_ID_HEADER)
					expect(routerCrashId).toMatch(/^req_[0-9a-f]{24}$/)
					expect(routerCrashId).not.toBe("req_build_stale")
					expect(
						logs.some((entry) => JSON.stringify(entry.message).includes("Unhandled API failure")),
					).toBe(true)
					expect(
						logs.every(
							(entry) =>
								entry.annotations.request_id === routerCrashId &&
								entry.annotations.service === "checkfu-api",
						),
					).toBe(true)

					mode = "handler-error"
					logs.length = 0
					const handlerCrash = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/agents/${targetAgent.id}`,
						headers: AUTH_HEADERS,
					}).pipe(Effect.annotateLogs({ caller: "edge", request_id: "req_caller_stale" }))
					expect(handlerCrash.status).toBe(500)
					const handlerCrashId = handlerCrash.headers.get(REQUEST_ID_HEADER)
					expect(handlerCrashId).toMatch(/^req_[0-9a-f]{24}$/)
					expect(handlerCrashId).not.toBe(routerCrashId)
					expect(handlerCrashId).not.toBe("req_caller_stale")
					expect(
						logs.some((entry) => JSON.stringify(entry.message).includes("Unhandled API failure")),
					).toBe(true)
					expect(
						logs.every(
							(entry) =>
								entry.annotations.request_id === handlerCrashId &&
								entry.annotations.service === "checkfu-api" &&
								entry.annotations.caller === "edge",
						),
					).toBe(true)

					mode = "conflict-without-request-id"
					const conflictRes = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/agents/${targetAgent.id}`,
						headers: AUTH_HEADERS,
					})
					expect(conflictRes.status).toBe(409)
					const conflictId = conflictRes.headers.get(REQUEST_ID_HEADER)
					expect(conflictId).toMatch(/^req_[0-9a-f]{24}$/)
					expect(yield* Effect.promise(() => conflictRes.json())).toEqual({
						type: "error",
						error: { type: "conflict_error", message: "Version conflict." },
						request_id: conflictId,
					})

					mode = "conflict-with-stale-request-id"
					const staleConflictRes = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/agents/${targetAgent.id}`,
						headers: AUTH_HEADERS,
					})
					expect(staleConflictRes.status).toBe(409)
					const staleConflictId = staleConflictRes.headers.get(REQUEST_ID_HEADER)
					expect(staleConflictId).toMatch(/^req_[0-9a-f]{24}$/)
					expect(staleConflictId).not.toBe("req_stale_other_request")
					expect(yield* Effect.promise(() => staleConflictRes.json())).toEqual({
						type: "error",
						error: { type: "conflict_error", message: "Stale version conflict." },
						request_id: staleConflictId,
					})
				}).pipe(Effect.scoped, Effect.provide([layer, captureLogger])),
			)
		} finally {
			await closeAll()
		}
	})

	it("traces HTTP requests once and skips health and query verification requests", async () => {
		const spans: Array<Tracer.NativeSpan> = []
		const captureTracer = Tracer.make({
			span(options) {
				const span = new Tracer.NativeSpan(options)
				spans.push(span)
				return span
			},
		})
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "unused", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const dispatch = (input: {
						readonly method: string
						readonly path: string
						readonly headers?: Record<string, string>
						readonly body?: unknown
					}) =>
						Effect.gen(function* () {
							let response!: Response
							const webRequest = new Request(`http://localhost${input.path}`, {
								method: input.method,
								headers: {
									...(input.body === undefined ? {} : { "content-type": "application/json" }),
									...input.headers,
								},
								...(input.body === undefined ? {} : { body: JSON.stringify(input.body) }),
							})
							yield* HttpEffect.toHandled(apiFetch, (_request, res) =>
								Effect.sync(() => {
									response = HttpServerResponse.toWeb(res)
								}),
							).pipe(
								Effect.provideService(
									HttpServerRequest.HttpServerRequest,
									HttpServerRequest.fromWeb(webRequest),
								),
							)
							return response
						})

					const healthRes = yield* dispatch({ method: "GET", path: "/health" })
					expect(healthRes.status).toBe(200)
					const challenge = yield* dispatch({
						method: "GET",
						path: "/v1/incoming/inc_123456789012345678901234?fixture_token=callback-secret",
					})
					expect(challenge.status).toBe(503)
					const connect = yield* dispatch({ method: "GET", path: "/connect/cns_tok_a.b" })
					expect(connect.status).toBe(401)
					expect(spans.filter((span) => span.kind === "server")).toHaveLength(0)

					const agentRes = yield* dispatch({
						method: "POST",
						path: "/v1/agents",
						headers: AUTH_HEADERS,
						body: { name: "Traced Agent", model: "gpt-4o-mini" },
					})
					expect(agentRes.status).toBe(201)
					const requestId = agentRes.headers.get(REQUEST_ID_HEADER)
					expect(requestId).toMatch(/^req_[0-9a-f]{24}$/)

					const httpSpans = spans.filter(
						(span) => span.kind === "server" && span.attributes.has("http.request.method"),
					)
					expect(httpSpans).toHaveLength(1)
					expect(httpSpans[0]?.attributes.get("request.id")).toBe(requestId)
					expect(httpSpans[0]?.attributes.get("http.request.method")).toBe("POST")
					expect(httpSpans[0]?.attributes.get("http.response.status_code")).toBe(201)
				}).pipe(
					Effect.scoped,
					Effect.provideService(Tracer.Tracer, captureTracer),
					Effect.provide([layer, ApiTracerDisabledWhen]),
				),
			)
		} finally {
			await closeAll()
		}
	})

	it("redacts malformed or non-handler API error envelopes before logging in handled()", async () => {
		const requestId = RequestId.make("req_redact_malformed_envelope")
		const privateBodyText = "PRIVATE_USER_MESSAGE_MUST_NOT_LOG"
		const privateErrorMessage = "PRIVATE_ERROR_DETAIL_MUST_NOT_LOG"
		const privateDiscriminator = "PRIVATE_DISCRIMINATOR_MUST_NOT_LOG"
		const logs: Array<unknown> = []
		const captureLogger = Logger.layer([
			Logger.make(({ message }) => {
				logs.push(message)
			}),
		])

		const cases = [
			{
				envelope: {
					type: "error",
					error: { type: "internal_error", message: 42 },
					accepted: [{ type: "user.message", content: [{ type: "text", text: privateBodyText }] }],
					failed_index: 1,
				},
				expectedLogged: { error_type: "internal_error", accepted_count: 1, failed_index: 1 },
			},
			{
				envelope: {
					type: "error",
					error: { type: "authentication_error", message: privateErrorMessage },
					accepted: [{ type: "user.message", content: [{ type: "text", text: privateBodyText }] }],
				},
				expectedLogged: { error_type: "authentication_error", accepted_count: 1 },
			},
			{
				envelope: {
					type: "error",
					error: { type: privateDiscriminator, message: privateErrorMessage },
					accepted: [{ type: "user.message", content: [{ type: "text", text: privateBodyText }] }],
				},
				expectedLogged: { error_type: "unknown", accepted_count: 1 },
			},
			{
				envelope: {
					type: "error",
					error: null,
					accepted: [{ type: "user.message", content: [{ type: "text", text: privateBodyText }] }],
				},
				expectedLogged: { error_type: "unknown", accepted_count: 1 },
			},
			{
				envelope: {
					type: "error",
					accepted: [{ type: "user.message", content: [{ type: "text", text: privateBodyText }] }],
				},
				expectedLogged: { error_type: "unknown", accepted_count: 1 },
			},
			{
				envelope: {
					type: "error",
					error: privateErrorMessage,
					accepted: [{ type: "user.message", content: [{ type: "text", text: privateBodyText }] }],
				},
				expectedLogged: { error_type: "unknown", accepted_count: 1 },
			},
			{
				envelope: {
					type: "error",
					error: { type: "conflict_error", message: privateErrorMessage },
					accepted: [{ type: "user.message", content: [{ type: "text", text: privateBodyText }] }],
					failed_index: Number.NaN,
					unconfirmed_index: Number.POSITIVE_INFINITY,
				},
				expectedLogged: { error_type: "conflict_error", accepted_count: 1 },
			},
		]

		for (const testCase of cases) {
			logs.length = 0
			const result = await Effect.runPromise(
				Effect.flip(
					handled(Effect.fail(testCase.envelope)).pipe(
						Effect.annotateLogs({ request_id: requestId }),
						Effect.provide(captureLogger),
					),
				),
			)
			expect(result).toEqual({
				type: "error",
				error: { type: "internal_error", message: "Internal server error." },
				request_id: requestId,
			})
			expect(logs).toEqual([["Unhandled API failure", testCase.expectedLogged]])
			const serialized = JSON.stringify(logs)
			expect(serialized).not.toContain(privateBodyText)
			expect(serialized).not.toContain(privateErrorMessage)
			expect(serialized).not.toContain(privateDiscriminator)
		}
	})
})
