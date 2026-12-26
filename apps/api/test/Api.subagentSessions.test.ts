import { expect, it } from "@effect/vitest"
import { SessionId } from "@checkfu/domain/Session"
import { decodeAgentTools } from "@checkfu/pi/session-protocol"
import * as Effect from "effect/Effect"
import { makeApiHandler } from "../src/Http/Router.ts"
import {
	AUTH_HEADERS,
	createIdleSession,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

interface Session {
	readonly id: string
	readonly status: string
	readonly archived_at: string | null
	readonly agent: { readonly id: string }
	readonly environment_id: string
	readonly metadata: Readonly<Record<string, string>>
}

it(
	"archives a parent's subagent sessions with it, and keeps the parent link out of a caller's reach",
	{ timeout: 30_000 },
	async () => {
		const world = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "Ready", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					const call = (method: string, path: string, body?: unknown) =>
						sendRequest(fetch, {
							method,
							path,
							headers: AUTH_HEADERS,
							...(body === undefined ? {} : { body }),
						})
					const read = (id: string) =>
						Effect.flatMap(call("GET", `/v1/sessions/${id}`), (response) =>
							Effect.promise(() => response.json() as Promise<Session>),
						)
					const parent = yield* read((yield* createIdleSession(fetch)).id)
					const open = (metadata: Readonly<Record<string, string>> = {}) =>
						call("POST", "/v1/sessions", {
							agent: parent.agent.id,
							environment_id: parent.environment_id,
							metadata,
						})
					const childResponse = yield* open({ team: "a" })
					const child = yield* Effect.promise(() => childResponse.json() as Promise<Session>)
					yield* world.sessionClient.service.forSession(SessionId.make(child.id)).patchDetails({
						metadata_json: JSON.stringify({ team: "a", parent_session_id: parent.id }),
					})
					world.sessionClient.storeFor(parent.id).recordSubagentSession(child.id, 1)

					expect((yield* open({ parent_session_id: parent.id })).status).toBe(400)
					expect(
						(yield* call("POST", `/v1/sessions/${child.id}`, {
							metadata: { parent_session_id: "sess_other" },
						})).status,
					).toBe(400)
					expect(
						(yield* call("POST", `/v1/sessions/${child.id}`, {
							metadata: { parent_session_id: null },
						})).status,
					).toBe(400)
					expect((yield* call("POST", `/v1/sessions/${child.id}`, { metadata: null })).status).toBe(
						200,
					)
					expect((yield* read(child.id)).metadata).toEqual({ parent_session_id: parent.id })

					const fork = yield* Effect.flatMap(
						call("POST", `/v1/sessions/${child.id}/fork`, {}),
						(response) => Effect.promise(() => response.json() as Promise<Session>),
					)
					expect(fork.metadata).not.toHaveProperty("parent_session_id")

					expect((yield* call("POST", `/v1/sessions/${parent.id}/archive`)).status).toBe(200)
					expect(yield* read(child.id)).toMatchObject({
						status: "terminated",
						archived_at: expect.any(String),
					})
				}).pipe(Effect.scoped, Effect.provide(world.layer)),
			)
		} finally {
			await world.closeAll()
		}
	},
)

it(
	"finishes archiving the subagent sessions when a delete that was cut is sent again",
	{ timeout: 30_000 },
	async () => {
		let cutAt: string | undefined
		const turnHeld = Promise.withResolvers<void>()
		const world = makePiDurableTestLayer(
			async (model, { messages }) => {
				if (JSON.stringify(messages.at(-1)).includes("Work on it")) {
					await turnHeld.promise
				}
				return makeAssistantReply(model, null, "Ready", 1, 1)
			},
			{
				wrapSessionClient: (client) => ({
					forSession: (id) => {
						const stub = client.forSession(id)
						return {
							...stub,
							archive: () => {
								if (cutAt === id) {
									cutAt = undefined
									return Effect.die(new Error("The request was cut off"))
								}
								return stub.archive()
							},
						}
					},
				}),
			},
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					const call = (method: string, path: string, body?: unknown) =>
						sendRequest(fetch, {
							method,
							path,
							headers: AUTH_HEADERS,
							...(body === undefined ? {} : { body }),
						})
					const read = (id: string) =>
						Effect.flatMap(call("GET", `/v1/sessions/${id}`), (response) =>
							Effect.promise(() => response.json() as Promise<Session>),
						)
					const parent = yield* createIdleSession(fetch)
					const idle = yield* createIdleSession(fetch)
					const running = yield* createIdleSession(fetch)
					const nested = yield* createIdleSession(fetch)
					const other = yield* createIdleSession(fetch)
					world.sessionClient.storeFor(parent.id).recordSubagentSession(idle.id, 1)
					world.sessionClient.storeFor(parent.id).recordSubagentSession(running.id, 1)
					world.sessionClient.storeFor(running.id).recordSubagentSession(nested.id, 1)
					yield* call("POST", `/v1/sessions/${running.id}/events`, {
						events: [{ type: "user.message", content: [{ type: "text", text: "Work on it" }] }],
					})
					expect((yield* read(running.id)).status).toBe("running")

					cutAt = running.id
					expect((yield* call("DELETE", `/v1/sessions/${parent.id}`)).status).toBe(500)
					expect(cutAt).toBeUndefined()

					expect((yield* call("DELETE", `/v1/sessions/${parent.id}`)).status).toBe(200)
					for (const { id } of [idle, running, nested]) {
						expect(yield* read(id), id).toMatchObject({
							status: "terminated",
							archived_at: expect.any(String),
						})
					}
					expect(yield* read(other.id)).toMatchObject({ status: "idle", archived_at: null })
					expect((yield* call("GET", `/v1/sessions/${parent.id}`)).status).toBe(404)
					expect((yield* call("DELETE", `/v1/sessions/${parent.id}`)).status).toBe(404)
				}).pipe(
					Effect.ensuring(Effect.sync(() => turnHeld.resolve())),
					Effect.scoped,
					Effect.provide(world.layer),
				),
			)
		} finally {
			await world.closeAll()
		}
	},
)

it(
	"archives a subagent session that a running turn starts while its session is being deleted",
	{ timeout: 30_000 },
	async () => {
		let startBeforeArchiveOf: string | undefined
		let startSubagent = () => {}
		const turnHeld = Promise.withResolvers<void>()
		const world = makePiDurableTestLayer(
			async (model) => {
				await turnHeld.promise
				return makeAssistantReply(model, null, "Ready", 1, 1)
			},
			{
				wrapSessionClient: (client) => ({
					forSession: (id) => {
						const stub = client.forSession(id)
						return {
							...stub,
							archive: () => {
								if (startBeforeArchiveOf === id) {
									startBeforeArchiveOf = undefined
									startSubagent()
								}
								return stub.archive()
							},
						}
					},
				}),
			},
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					const call = (method: string, path: string, body?: unknown) =>
						sendRequest(fetch, {
							method,
							path,
							headers: AUTH_HEADERS,
							...(body === undefined ? {} : { body }),
						})
					const read = (id: string) =>
						Effect.flatMap(call("GET", `/v1/sessions/${id}`), (response) =>
							Effect.promise(() => response.json() as Promise<Session>),
						)
					const parent = yield* createIdleSession(fetch)
					const child = yield* createIdleSession(fetch)
					for (const { id } of [parent, child]) {
						yield* call("POST", `/v1/sessions/${id}/events`, {
							events: [{ type: "user.message", content: [{ type: "text", text: "Work on it" }] }],
						})
						expect((yield* read(id)).status).toBe("running")
					}

					startBeforeArchiveOf = parent.id
					startSubagent = () =>
						world.sessionClient.storeFor(parent.id).recordSubagentSession(child.id, 1)
					expect((yield* call("DELETE", `/v1/sessions/${parent.id}`)).status).toBe(200)
					expect(startBeforeArchiveOf).toBeUndefined()
					expect(yield* read(child.id)).toMatchObject({
						status: "terminated",
						archived_at: expect.any(String),
					})
					expect((yield* call("GET", `/v1/sessions/${parent.id}`)).status).toBe(404)
				}).pipe(
					Effect.ensuring(Effect.sync(() => turnHeld.resolve())),
					Effect.scoped,
					Effect.provide(world.layer),
				),
			)
		} finally {
			await world.closeAll()
		}
	},
)

it.each([
	"archives the subagent sessions of a run that needs no session kept after it",
	"answers a run whose subagent session is out of reach when it ends",
])("%s", async (name) => {
	const reachable = !name.includes("out of reach")
	let unreachable: string | undefined
	const opened: Array<string> = []
	let duringRun = () => {}
	const world = makePiDurableTestLayer(
		async (model) => {
			duringRun()
			return makeAssistantReply(model, null, "Ready", 1, 1)
		},
		{
			wrapSessionClient: (client) => ({
				forSession: (id) => {
					const stub = client.forSession(id)
					return {
						...stub,
						archive: () =>
							id === unreachable ? Effect.die(new Error("Out of reach")) : stub.archive(),
						init: (input) => {
							opened.push(input.sessionId)
							return stub.init(input)
						},
					}
				},
			}),
		},
	)
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch } = yield* makeApiHandler
				const call = (method: string, path: string, body?: unknown) =>
					sendRequest(fetch, {
						method,
						path,
						headers: AUTH_HEADERS,
						...(body === undefined ? {} : { body }),
					})
				const read = (id: string) =>
					Effect.flatMap(call("GET", `/v1/sessions/${id}`), (response) =>
						Effect.promise(() => response.json() as Promise<Session>),
					)
				const child = yield* read((yield* createIdleSession(fetch)).id)
				let parent = ""
				unreachable = reachable ? undefined : child.id
				duringRun = () => {
					parent = opened.at(-1) ?? ""
					world.sessionClient.storeFor(parent).recordSubagentSession(child.id, 1)
				}
				const answered = yield* call("POST", "/v1/runs", {
					agent: child.agent.id,
					environment_id: child.environment_id,
					prompt: "Work on it",
				})
				expect(answered.status).toBe(200)
				expect(yield* Effect.promise(() => answered.json())).toMatchObject({ status: "completed" })
				if (!reachable) {
					expect(yield* read(child.id)).toMatchObject({ archived_at: null })
					expect(yield* read(parent)).toMatchObject({ archived_at: expect.any(String) })
					return
				}
				expect(parent).not.toBe(child.id)
				expect((yield* call("GET", `/v1/sessions/${parent}`)).status).toBe(404)
				expect(yield* read(child.id)).toMatchObject({
					status: "terminated",
					archived_at: expect.any(String),
				})
			}).pipe(Effect.scoped, Effect.provide(world.layer)),
		)
	} finally {
		await world.closeAll()
	}
})

it(
	"leaves the custom tools that nobody would answer out of a subagent that copies its parent's agent",
	{ timeout: 30_000 },
	async () => {
		const world = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "Ready", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					const call = (path: string, body: unknown) =>
						Effect.gen(function* () {
							const response = yield* sendRequest(fetch, {
								method: "POST",
								path,
								headers: AUTH_HEADERS,
								body,
							})
							const text = yield* Effect.promise(() => response.text())
							expect(response.ok, text).toBe(true)
							return JSON.parse(text) as { readonly id: string }
						})
					const custom = (name: string, url?: string) => ({
						type: "custom",
						name,
						description: "Looks a value up.",
						input_schema: { type: "object", properties: {} },
						...(url === undefined ? {} : { url }),
					})
					const agent = yield* call("/v1/agents", {
						name: "Lead",
						model: "gpt-4o-mini",
						subagents: {},
						tools: [custom("ask_the_app"), custom("ask_the_url", "https://example.com/tools/look")],
					})
					const parent = yield* call("/v1/sessions", { agent: agent.id })
					const child = yield* call("/v1/sessions", { agent: agent.id })
					yield* world.sessionClient.service.forSession(SessionId.make(child.id)).patchDetails({
						metadata_json: JSON.stringify({ parent_session_id: parent.id }),
					})
					const toolsOf = (session: string) =>
						Effect.gen(function* () {
							yield* call(`/v1/sessions/${session}/runs`, { prompt: "Go", wait: true })
							return decodeAgentTools(world.requests.at(-1)?.tools ?? "").flatMap((tool) =>
								tool.type === "custom" ? [tool.name] : [],
							)
						})
					expect(yield* toolsOf(parent.id)).toEqual(["ask_the_app", "ask_the_url"])
					expect(yield* toolsOf(child.id)).toEqual(["ask_the_url"])
				}).pipe(Effect.scoped, Effect.provide(world.layer)),
			)
		} finally {
			await world.closeAll()
		}
	},
)
