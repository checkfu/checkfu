import { createHash } from "node:crypto"
import { ArtifactId } from "@checkfu/sdk/Schemas"
import {
	AuthenticationError,
	Checkfu,
	CheckfuClient,
	ConflictError,
	NotFoundError,
} from "@checkfu/sdk"
import type { JsonSessionEvent, SessionEvent } from "@checkfu/sdk"
import { RuntimeContext } from "alchemy/RuntimeContext"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Schedule from "effect/Schedule"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Stream from "effect/Stream"
import { AgentVersionWaitTimeout, makeApiHandler } from "../src/Http/Router.ts"
import {
	TEST_API_KEY,
	TEST_RUNTIME,
	makeAssistantReply,
	makePiDurableTestLayer,
} from "./helpers/ApiHarness.ts"

const makeFetchBridge =
	(
		runEffect: <A>(effect: Effect.Effect<A>) => Promise<A>,
		apiFetch: Effect.Effect<
			HttpServerResponse.HttpServerResponse,
			never,
			HttpServerRequest.HttpServerRequest | RuntimeContext
		>,
	): typeof globalThis.fetch =>
	async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		const sent = new Request(input, init)
		const body = sent.body === null ? null : new Uint8Array(await sent.arrayBuffer())
		const headers = new Headers(sent.headers)
		if (body !== null) {
			headers.set("content-length", String(body.byteLength))
		}
		const request = new Request(sent.url, {
			method: sent.method,
			headers,
			...(body === null ? {} : { body }),
		})
		const serverResponse = await runEffect(
			apiFetch.pipe(
				Effect.provideService(
					HttpServerRequest.HttpServerRequest,
					HttpServerRequest.fromWeb(request),
				),
				Effect.provideService(RuntimeContext, TEST_RUNTIME),
			),
		)
		return HttpServerResponse.toWeb(serverResponse)
	}

describe("@checkfu/sdk live API integration", () => {
	it.live(
		"exercises full Effect-native CheckfuClient lifecycle against makeApiHandler",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const { layer } = makePiDurableTestLayer(async (model, context) => {
						const lastUser = context.messages
							.filter((m) => m.role === "user")
							.map((m) =>
								typeof m.content === "string"
									? m.content
									: m.content.map((p) => (p.type === "text" ? p.text : "")).join(""),
							)
							.at(-1)
						return makeAssistantReply(model, null, `Echo: ${lastUser ?? ""}`, 4, 6)
					})

					yield* Effect.gen(function* () {
						const { fetch: apiFetch } = yield* makeApiHandler
						const services = yield* Effect.context<never>()
						const runEffect = Effect.runPromiseWith(services)
						const bridgeFetch = makeFetchBridge(runEffect, apiFetch)

						const sdkLayer = CheckfuClient.layerFetch({
							apiKey: TEST_API_KEY,
							baseURL: "http://localhost:1337",
							fetch: bridgeFetch,
							maxRetries: 0,
						})

						yield* Effect.gen(function* () {
							const client = yield* CheckfuClient

							const createdAgentRes = yield* client.agents.create(
								{
									name: "SDK Agent",
									model: "gpt-4o-mini",
									system: "Be concise.",
								},
								{ idempotencyKey: "sdk-idem-agent-1", withResponse: true },
							)
							expect(createdAgentRes.status).toBe(201)
							expect(createdAgentRes.requestId).toBeTruthy()
							const agent = createdAgentRes.data
							expect(agent.name).toBe("SDK Agent")
							expect(agent.version).toBe(1)

							const replayedAgent = yield* client.agents.create(
								{
									name: "SDK Agent",
									model: "gpt-4o-mini",
									system: "Be concise.",
								},
								{ idempotencyKey: "sdk-idem-agent-1" },
							)
							expect(replayedAgent.id).toBe(agent.id)

							const fetchedAgent = yield* client.agents.retrieve(agent.id)
							expect(fetchedAgent.id).toBe(agent.id)

							const updatedAgent = yield* client.agents.update(agent.id, {
								version: agent.version,
								description: "Updated via SDK",
							})
							expect(updatedAgent.version).toBe(2)
							expect(updatedAgent.description).toBe("Updated via SDK")

							const conflictErr = yield* Effect.flip(
								client.agents.update(agent.id, { version: 1, name: "Stale" }),
							)
							expect(conflictErr._tag).toBe("ConflictError")
							expect(conflictErr).toBeInstanceOf(ConflictError)

							const env = yield* client.environments.create({ name: "sdk-env" })
							expect(env.name).toBe("sdk-env")
							const env2 = yield* client.environments.create({ name: "disposable-env" })
							const deleted = yield* client.environments.delete(env2.id)
							expect(deleted).toEqual({ id: env2.id, type: "environment_deleted" })
							const missingEnvErr = yield* Effect.flip(client.environments.retrieve(env2.id))
							expect(missingEnvErr._tag).toBe("NotFoundError")
							const listedEnvironments = yield* Stream.runCollect(
								client.environments.listStream({ limit: 1, include_archived: true }),
							).pipe(
								Effect.repeat({
									schedule: Schedule.spaced("5 millis"),
									times: 400,
									until: (entries) => entries.length === 1,
								}),
							)
							expect(Array.from(listedEnvironments, (entry) => entry.id)).toEqual([env.id])

							const artifact = yield* client.artifacts.create({
								name: "sdk-artifact",
								files: [{ path: "index.html", content: "<h1>Hi</h1>" }],
							})
							const listedArtifacts = yield* Stream.runCollect(
								client.artifacts.listStream({ limit: 1, order: "desc" }),
							).pipe(
								Effect.repeat({
									schedule: Schedule.spaced("5 millis"),
									times: 400,
									until: (entries) => entries.length === 1,
								}),
							)
							expect(Array.from(listedArtifacts, (entry) => entry.name)).toEqual(["sdk-artifact"])
							expect(Array.from(listedArtifacts, (entry) => entry.id)).toEqual([artifact.id])

							const session = yield* client.sessions.create({
								agent: agent.id,
								environment_id: env.id,
								title: "SDK Effect Session",
							})
							expect(session.status).toBe("idle")

							const sendReceipt = yield* client.sessions.events.send(session.id, {
								events: [
									{
										id: "evt_user_1",
										type: "user.message",
										content: [{ type: "text", text: "Hello from Effect SDK" }],
									},
								],
							})
							expect(sendReceipt.data).toHaveLength(1)
							const firstReceipt = sendReceipt.data[0]
							expect(firstReceipt?.type).toBe("user.message")
							if (firstReceipt?.type === "user.message") {
								expect(firstReceipt.turn).toBe(1)
								expect(firstReceipt.id).toMatch(/^sevt_/)
								expect(firstReceipt.processed_at).toBeNull()
							}

							const liveEvents = yield* client.sessions.events.stream(session.id).pipe(
								Stream.takeUntil((ev: SessionEvent) => ev.type === "session.status_idle"),
								Stream.runCollect,
							)
							const liveArray = Array.from(liveEvents)
							expect(liveArray.find((event) => event.type === "user.message")?.id).toBe(
								firstReceipt?.id,
							)
							const agentMsg = liveArray.find((e) => e.type === "agent.message")
							expect(agentMsg?.type).toBe("agent.message")
							if (agentMsg?.type === "agent.message") {
								expect(agentMsg.content[0]?.text).toBe("Echo: Hello from Effect SDK")
							}

							const pagedEvents = yield* Stream.runCollect(
								client.sessions.events.listStream(session.id, { limit: 2, order: "asc" }),
							)
							expect(Array.from(pagedEvents).map((e) => e.seq)).toEqual(liveArray.map((e) => e.seq))

							const archivedSession = yield* client.sessions.archive(session.id)
							expect(archivedSession.archived_at).not.toBeNull()

							const afterCursor = liveArray.at(-1)?.seq ?? 0
							const tailEvents = yield* Stream.runCollect(
								client.sessions.events.stream(session.id, { after: afterCursor }),
							)
							const tailArray = Array.from(tailEvents)
							expect(tailArray.at(-1)?.type).toBe("session.archived")

							const postArchiveCursor = tailArray.at(-1)?.seq ?? afterCursor
							const empty204 = yield* Stream.runCollect(
								client.sessions.events.stream(session.id, { after: postArchiveCursor }),
							)
							expect(Array.from(empty204)).toEqual([])

							const archivedAgent = yield* client.agents.archive(agent.id)
							expect(archivedAgent.archived_at).not.toBeNull()
						}).pipe(Effect.provide(sdkLayer))

						const badAuthErr = yield* Effect.gen(function* () {
							const client = yield* CheckfuClient
							return yield* Effect.flip(client.agents.retrieve("agent_any"))
						}).pipe(
							Effect.provide(
								CheckfuClient.layerFetch({
									apiKey: "ck_wrong_key",
									baseURL: "http://localhost:1337",
									fetch: bridgeFetch,
									maxRetries: 0,
								}),
							),
						)
						expect(badAuthErr._tag).toBe("AuthenticationError")
						expect(badAuthErr).toBeInstanceOf(AuthenticationError)
					}).pipe(Effect.provide(layer))
				}),
			),
		{ timeout: 15_000 },
	)

	it.live(
		"exercises Promise / AsyncIterable Checkfu facade end-to-end against makeApiHandler",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const { layer } = makePiDurableTestLayer(async (model) =>
						makeAssistantReply(model, null, "Hello from Promise SDK", 4, 6),
					)

					yield* Effect.gen(function* () {
						const { fetch: apiFetch } = yield* makeApiHandler
						const services = yield* Effect.context<never>()
						const runEffect = Effect.runPromiseWith(services)
						const bridgeFetch = makeFetchBridge(runEffect, apiFetch)

						const client = new Checkfu({
							apiKey: TEST_API_KEY,
							baseURL: "http://localhost:1337",
							fetch: bridgeFetch,
							maxRetries: 0,
						})

						yield* Effect.promise(async () => {
							try {
								const createdAgent = await client.agents.create({
									name: "Promise Agent",
									model: "gpt-4o-mini",
								})
								const agent = createdAgent
								expect(typeof agent.created_at).toBe("string")

								const env = await client.environments.create({ name: "promise-env" })

								const session = await client.sessions.create({
									agent: { type: "agent", id: agent.id, version: agent.version },
									environment_id: env.id,
								})
								expect(session.agent).toMatchObject({ type: "agent", id: agent.id, version: 1 })
								const listedSessions = async () => {
									const ids: Array<string> = []
									for await (const entry of client.sessions.list({ agent_id: agent.id })) {
										ids.push(entry.id)
									}
									return ids
								}
								await expect.poll(() => listedSessions(), { timeout: 5000 }).toEqual([session.id])

								const receipt = await client.sessions.events.send(session.id, {
									events: [
										{
											type: "user.message",
											content: [{ type: "text", text: "Ping" }],
										},
									],
								})
								expect(receipt.data[0]?.type).toBe("user.message")

								const stream = await client.sessions.events.stream(session.id)
								const seen: Array<JsonSessionEvent> = []
								for await (const event of stream) {
									seen.push(event)
									if (event.type === "session.status_idle") {
										break
									}
								}
								expect(seen.some((e) => e.type === "agent.message")).toBe(true)
								expect(typeof seen[0]?.created_at).toBe("string")

								const allEvents: Array<JsonSessionEvent> = []
								for await (const event of client.sessions.events.list(session.id, { limit: 2 })) {
									allEvents.push(event)
								}
								expect(allEvents.length).toBeGreaterThanOrEqual(seen.length)

								await expect(client.sessions.retrieve("sess_does_not_exist")).rejects.toThrow(
									NotFoundError,
								)

								expect(session.type).toBe("session")
							} finally {
								await client.close()
							}
						})
					}).pipe(Effect.provide(layer))
				}),
			),
		{ timeout: 15_000 },
	)

	it.live(
		"returns the created agent when its views are slow",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const { layer } = makePiDurableTestLayer(async (model) =>
						makeAssistantReply(model, null, "ok", 2, 2),
					)

					yield* Effect.gen(function* () {
						const { fetch: apiFetch } = yield* makeApiHandler.pipe(
							Effect.provideService(AgentVersionWaitTimeout, "0 millis"),
						)
						const services = yield* Effect.context<never>()
						const runEffect = Effect.runPromiseWith(services)
						const bridgeFetch = makeFetchBridge(runEffect, apiFetch)

						const sdkLayer = CheckfuClient.layerFetch({
							apiKey: TEST_API_KEY,
							baseURL: "http://localhost:1337",
							fetch: bridgeFetch,
							maxRetries: 0,
						})

						yield* Effect.gen(function* () {
							const client = yield* CheckfuClient
							const created = yield* client.agents.create(
								{ name: "Slow View Agent", model: "gpt-4o-mini" },
								{ withResponse: true },
							)
							expect(created.status).toBe(201)
							expect(created.data).toMatchObject({
								type: "agent",
								name: "Slow View Agent",
								version: 1,
							})
							expect(created.data.updated_at).toEqual(created.data.created_at)
						}).pipe(Effect.provide(sdkLayer))
					}).pipe(Effect.provide(layer))
				}),
			),
		{ timeout: 15_000 },
	)

	it.live(
		"uploads a file through the typed SDK client and builds artifact versions from it",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const { layer } = makePiDurableTestLayer(async (model) =>
						makeAssistantReply(model, null, "ok", 1, 1),
					)
					yield* Effect.gen(function* () {
						const { fetch: apiFetch } = yield* makeApiHandler
						const runEffect = Effect.runPromiseWith(yield* Effect.context<never>())
						const sdkLayer = CheckfuClient.layerFetch({
							apiKey: TEST_API_KEY,
							baseURL: "http://localhost:1337",
							fetch: makeFetchBridge(runEffect, apiFetch),
							maxRetries: 0,
						})
						yield* Effect.gen(function* () {
							const { raw } = yield* CheckfuClient
							const bytes = Uint8Array.from({ length: 4096 }, (_, index) => index % 251)
							const sha256 = createHash("sha256").update(bytes).digest("hex")
							const file = yield* raw.files.upload({
								query: { filename: "data.bin" },
								headers: {},
								payload: bytes,
							})
							expect(file).toMatchObject({ type: "file", size: 4096, sha256 })
							const created = yield* raw.artifacts.create({
								headers: {},
								payload: { name: "Bytes", files: [{ path: "data.bin", file_id: file.id }] },
							})
							expect(created).toMatchObject({
								type: "artifact",
								version: 1,
								files: [{ path: "data.bin", sha256, size: 4096 }],
							})
							const artifact = { id: ArtifactId.make(created.id) }
							const version = yield* raw.artifacts.createVersion({
								params: { artifact_id: artifact.id },
								payload: {
									version: 1,
									files: [
										{ path: "kept.bin", sha256 },
										{ path: "notes.txt", content: "inline" },
									],
								},
							})
							expect(version).toMatchObject({ version: 2, file_count: 2, total_bytes: 4102 })
						}).pipe(Effect.provide(sdkLayer))
					}).pipe(Effect.provide(layer))
				}),
			),
		{ timeout: 15_000 },
	)
})
