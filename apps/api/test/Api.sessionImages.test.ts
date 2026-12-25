import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import { expect, it } from "@effect/vitest"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Schedule from "effect/Schedule"
import { makeApiHandler } from "../src/Http/Router.ts"
import { InboundChannels } from "../src/Incoming/InboundChannels.ts"
import type { SessionClientService } from "../src/Session/SessionClient.ts"
import { tokenSigningFor } from "../src/Session/TokenSigning.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

const PNG =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="

type ImageSource =
	| { readonly type: "file"; readonly file_id: string }
	| { readonly type: "base64"; readonly media_type: string; readonly data: string }

type FileSource = Extract<ImageSource, { readonly type: "file" }>

interface NewSession {
	readonly resources?: ReadonlyArray<FileSource>
}

const inMessage = (source: ImageSource) => ({
	type: "user.message",
	content: [{ type: "image", source }],
})

interface Reply {
	readonly status: number
	readonly body: any
}

type TenantMemory = ReturnType<typeof makePiDurableTestLayer>["tenantClient"]

const world = async (
	body: (tools: {
		readonly call: (method: string, path: string, payload?: unknown) => Effect.Effect<Reply>
		readonly tenants: TenantMemory
		/** A new session, and the File of the image sent inside its first message. */
		readonly withImage: Effect.Effect<{ readonly session: string; readonly image: string }>
		readonly newSession: (extra?: NewSession) => Effect.Effect<Reply>
		readonly send: (session: string, source: ImageSource) => Effect.Effect<Reply>
		readonly statusOf: (file: string) => Effect.Effect<number>
		/** Deletes the session and waits until its cleanup is over. */
		readonly drop: (session: string) => Effect.Effect<void>
	}) => Effect.Effect<void>,
	wrapSessionClient?: (client: SessionClientService) => SessionClientService,
	channels?: typeof InboundChannels.Service,
) => {
	const harness = makePiDurableTestLayer(
		async (model, { messages }) =>
			JSON.stringify(messages.at(-1)).includes("screenshot") && messages.at(-1)?.role === "user"
				? {
						...makeAssistantReply(model, null, "", 1, 1),
						content: [{ type: "toolCall", id: "c1", name: "take_screenshot", arguments: {} }],
						stopReason: "toolUse",
					}
				: makeAssistantReply(model, null, "seen", 1, 1),
		{ mcpTools: [], ...(wrapSessionClient === undefined ? {} : { wrapSessionClient }) },
	)
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch } = yield* makeApiHandler.pipe(
					Effect.provide(tokenSigningFor("test-session-images")),
					(handler) =>
						channels === undefined
							? handler
							: Effect.provideService(handler, InboundChannels, channels),
				)
				let keys = 0
				const call = (method: string, path: string, payload?: unknown) =>
					Effect.gen(function* () {
						const response = yield* sendRequest(fetch, {
							method,
							path: `/v1${path}`,
							headers: {
								...AUTH_HEADERS,
								...(path === "/automations" ? { "idempotency-key": `key-${(keys += 1)}` } : {}),
							},
							...(payload === undefined ? {} : { body: payload }),
						})
						const text = yield* Effect.promise(() => response.text())
						return { status: response.status, body: text === "" ? null : JSON.parse(text) }
					})
				const agent = (yield* call("POST", "/agents", { name: "Viewer", model: "gpt-4o-mini" }))
					.body
				const environment = (yield* call("POST", "/environments", { name: "Env" })).body
				const newSession = (extra: NewSession = {}) =>
					call("POST", "/sessions", { agent: agent.id, environment_id: environment.id, ...extra })
				const send = (session: string, source: ImageSource) =>
					call("POST", `/sessions/${session}/events`, {
						events: [inMessage(source)],
					})
				const idle = (session: string) =>
					call("GET", `/sessions/${session}`).pipe(
						Effect.repeat({
							until: ({ body: { status } }) => status === "idle",
							schedule: Schedule.spaced("10 millis"),
							times: 500,
						}),
					)
				yield* body({
					call,
					tenants: harness.tenantClient,
					newSession,
					send,
					withImage: Effect.gen(function* () {
						const session = (yield* newSession()).body.id as string
						const sent = yield* send(session, {
							type: "base64",
							media_type: "image/png",
							data: PNG,
						})
						expect(sent.status, JSON.stringify(sent.body)).toBe(200)
						yield* idle(session)
						const events = (yield* call("GET", `/sessions/${session}/events?limit=100`)).body
							.data as ReadonlyArray<{
							readonly content?: ReadonlyArray<{ readonly file_id?: string }>
						}>
						const image = events
							.flatMap(({ content }) => content ?? [])
							.find(({ file_id }) => file_id !== undefined)
						return { session, image: image?.file_id ?? "" }
					}),
					statusOf: (file) => Effect.map(call("GET", `/files/${file}`), ({ status }) => status),
					drop: (session) =>
						Effect.gen(function* () {
							yield* idle(session)
							expect((yield* call("DELETE", `/sessions/${session}`)).status).toBe(200)
							const directory = harness.tenantClient.service.directory
							yield* directory.lookupSessionDirectory(session).pipe(
								Effect.repeat({
									until: (row) => row === null,
									schedule: Schedule.spaced("10 millis"),
									times: 500,
								}),
							)
						}),
				})
			}).pipe(Effect.scoped, Effect.provide(harness.layer)),
		)
	} finally {
		await harness.closeAll()
	}
}

it("deletes the images sent inside a session's messages with the session, and announces each once", () =>
	world(({ call, drop, statusOf, tenants, withImage }) =>
		Effect.gen(function* () {
			const { session, image } = yield* withImage
			const other = yield* withImage
			expect((yield* call("GET", `/files/${image}`)).body.origin).toEqual({ type: "upload" })
			expect((yield* call("GET", `/files?session_id=${session}`)).body.data).toEqual([])
			yield* drop(session)
			expect(yield* statusOf(image)).toBe(404)
			expect(yield* statusOf(other.image)).toBe(200)

			const announced: Array<string> = []
			const purged: Array<string> = []
			const runAlarms = Effect.flatMap(Clock.currentTimeMillis, (now) =>
				Effect.promise(() =>
					tenants.runAlarms(DEFAULT_WORKSPACE_ID, now + 60_000, {
						purge: async (_, id) => {
							purged.push(id)
						},
						announceExpired: async ({ id }) => {
							announced.push(id)
						},
					}),
				),
			)
			yield* runAlarms
			expect({ announced, purged }).toEqual({ announced: [image], purged: [image] })
			expect((yield* call("GET", "/files")).body.data).toMatchObject([{ id: other.image }])

			// The cleanup may run again after it was cut.
			const tenant = tenants.service.forTenant(DEFAULT_WORKSPACE_ID)
			expect(yield* tenant.deleteSessionImages(session)).toBe(false)
			yield* runAlarms
			expect(announced).toEqual([image])
		}),
	))

it.each([
	["a fork", (_: string, session: string) => ["POST", `/sessions/${session}/fork`, {}]],
	["a link", (file: string) => ["POST", `/files/${file}/links`, { expires_in_seconds: 900 }]],
	[
		"a workflow's File step",
		(file: string) => [
			"POST",
			"/automations",
			{
				name: "Read",
				start: "read",
				nodes: {
					read: { type: "file", action: "read", file_id: file, then: { out: null, error: null } },
				},
			},
		],
	],
] as const)("keeps an image that %s uses", (_, request) =>
	world(({ call, drop, statusOf, withImage }) =>
		Effect.gen(function* () {
			const { session, image } = yield* withImage
			const [method, path, payload] = request(image, session)
			const used = yield* call(String(method), String(path), payload)
			expect(used.status, JSON.stringify(used.body)).toBeLessThan(300)
			yield* drop(session)
			expect(yield* statusOf(image)).toBe(200)
		}),
	),
)

const LOOK = [{ type: "user.message", content: [{ type: "text", text: "Look." }] }]

it.each([
	["a message", (file: FileSource) => ["/sessions/SESSION/events", { events: [inMessage(file)] }]],
	[
		"a new session's message",
		(file: FileSource) => ["/sessions", { initial_events: [inMessage(file)] }],
	],
	["a new session's mount", (file: FileSource) => ["/sessions", { resources: [file] }]],
	["a mount", (file: FileSource) => ["/sessions/SESSION/resources", file]],
	[
		"an automation",
		(file: FileSource) => [
			"/automations",
			{ name: "Look", initial_events: LOOK, resources: [file] },
		],
	],
	[
		"an automation's Agent step",
		(file: FileSource) => [
			"/automations",
			{
				name: "Look in a step",
				start: "look",
				nodes: { look: { type: "agent", prompt: "Look.", resources: [file] } },
			},
		],
	],
] as const)("keeps an image that %s names", (_, request) =>
	world(({ call, drop, newSession, statusOf, withImage }) =>
		Effect.gen(function* () {
			const { session, image } = yield* withImage
			const reader = (yield* newSession()).body
			const [path, payload] = request({ type: "file", file_id: image })
			const used = yield* call("POST", String(path).replace("SESSION", reader.id), {
				...(path === "/sessions" || path === "/automations"
					? { agent: reader.agent.id, environment_id: reader.environment_id }
					: {}),
				...Object(payload),
			})
			expect(used.status, JSON.stringify(used.body)).toBeLessThan(300)
			yield* drop(session)
			expect(yield* statusOf(image)).toBe(200)
		}),
	),
)

it("keeps an image that an answer to a custom tool names", () =>
	world(({ call, drop, newSession, statusOf, withImage }) =>
		Effect.gen(function* () {
			const { session, image } = yield* withImage
			const { environment_id } = (yield* newSession()).body
			const agent = (yield* call("POST", "/agents", {
				name: "Asks",
				model: "gpt-4o-mini",
				tools: [
					{
						type: "custom",
						name: "take_screenshot",
						description: "Takes a screenshot",
						input_schema: { type: "object", properties: {} },
					},
				],
			})).body
			const reader = (yield* call("POST", "/sessions", { agent: agent.id, environment_id })).body
			yield* call("POST", `/sessions/${reader.id}/events`, {
				events: [{ type: "user.message", content: [{ type: "text", text: "screenshot" }] }],
			})
			const use = yield* call("GET", `/sessions/${reader.id}/events?limit=100`).pipe(
				Effect.map(({ body }) =>
					(body.data as ReadonlyArray<{ readonly id: string; readonly type: string }>).find(
						({ type }) => type === "agent.custom_tool_use",
					),
				),
				Effect.repeat({
					until: (found) => found !== undefined,
					schedule: Schedule.spaced("10 millis"),
					times: 500,
				}),
			)
			const answered = yield* call("POST", `/sessions/${reader.id}/events`, {
				events: [
					{
						type: "user.custom_tool_result",
						custom_tool_use_id: use?.id,
						content: [{ type: "image", source: { type: "file", file_id: image } }],
					},
				],
			})
			expect(answered.status, JSON.stringify([use, answered.body])).toBe(200)
			yield* drop(session)
			expect(yield* statusOf(image)).toBe(200)
		}),
	))

it("keeps an image that an automation's draft names", () =>
	world(({ call, drop, newSession, statusOf, withImage }) =>
		Effect.gen(function* () {
			const { session, image } = yield* withImage
			const reader = (yield* newSession()).body
			const automation = (yield* call("POST", "/automations", {
				name: "Draft",
				start: "done",
				nodes: { done: { type: "end", result: "Done" } },
			})).body
			const saved = yield* call("PUT", `/automations/${automation.id}/draft`, {
				revision: 0,
				base_revision: 1,
				definition: {
					name: "Draft",
					agent: reader.agent.id,
					environment_id: reader.environment_id,
					initial_events: LOOK,
					resources: [{ type: "file", file_id: image }],
				},
			})
			expect(saved.status, JSON.stringify(saved.body)).toBe(200)
			yield* drop(session)
			expect(yield* statusOf(image)).toBe(200)
		}),
	))

it("keeps an image that a channel message links to", () => {
	const channel = "0".repeat(24)
	const sent: Array<string> = []
	return world(
		({ call, drop, statusOf, withImage }) =>
			Effect.gen(function* () {
				const { session, image } = yield* withImage
				const answer = yield* call(
					"POST",
					`/inbound_channels/inc_${channel}/conversations/chc_${channel}${"1".repeat(24)}/messages`,
					{ text: "Here it is.", files: [{ file_id: image }] },
				)
				expect(answer.status, JSON.stringify(answer.body)).toBeLessThan(300)
				expect(sent).toEqual([expect.stringContaining(image)])
				yield* drop(session)
				expect(yield* statusOf(image)).toBe(200)
			}),
		undefined,
		{
			send: (_channel: string, _workspace: string, _conversation: string, text: string) =>
				Effect.sync(() => {
					sent.push(text)
					return { status: "sent", id: `chm_${"0".repeat(24)}`, createdAt: 0 }
				}),
		} as never,
	)
})

it.each(["with its credential", "before it has one"])(
	"keeps an image that a channel made %s mounts, and refuses one that is gone",
	(when) => {
		const made: Array<string> = []
		const make = (_: string, input: { readonly agent_id: string }) =>
			Effect.sync(() => {
				made.push(input.agent_id)
				return {
					id: `inc_${"0".repeat(24)}`,
					type: "slack",
					agent_id: input.agent_id,
					environment_id: `env_${"0".repeat(24)}`,
					credential: null,
					path: "/v1/inbound/0",
					receiver_url: "https://api.example.com/v1/inbound/0",
					registration: { status: "pending" },
				}
			})
		return world(
			({ call, drop, newSession, statusOf, withImage }) =>
				Effect.gen(function* () {
					const { session, image } = yield* withImage
					const reader = (yield* newSession()).body
					const create = (file_id: string) =>
						call("POST", "/inbound_channels", {
							type: "slack",
							agent_id: reader.agent.id,
							environment_id: reader.environment_id,
							resources: [{ type: "file", file_id }],
							...(when === "with its credential"
								? {
										signing_secret: "fixture-signing-secret",
										credential: { vault_id: "vault-fixture", credential_id: "credential-fixture" },
									}
								: {}),
						})
					const created = yield* create(image)
					expect(created.status, JSON.stringify(created.body)).toBe(201)
					yield* drop(session)
					expect(yield* statusOf(image)).toBe(200)

					const other = yield* withImage
					yield* drop(other.session)
					const refused = yield* create(other.image)
					expect(refused.status).toBe(404)
					expect(refused.body.error.message).toBe(`File ${other.image} not found.`)
					expect(made).toHaveLength(1)
				}),
			undefined,
			{ create: make, createPending: make } as never,
		)
	},
)

it("refuses a request that names an image the session's cleanup has deleted", () =>
	world(({ call, newSession, send, statusOf, tenants, withImage }) =>
		Effect.gen(function* () {
			const { session, image } = yield* withImage
			const reader = (yield* newSession()).body.id
			const tenant = tenants.service.forTenant(DEFAULT_WORKSPACE_ID)
			yield* tenant.deleteSessionImages(session)
			expect((yield* send(reader, { type: "file", file_id: image })).status).toBe(404)
			expect((yield* newSession({ resources: [{ type: "file", file_id: image }] })).status).toBe(
				404,
			)
			expect(
				(yield* call("POST", `/files/${image}/links`, { expires_in_seconds: 900 })).status,
			).toBe(404)
			expect(yield* statusOf(image)).toBe(404)
		}),
	))

it("makes no fork of a session that is deleted while it is read", () => {
	let beforeRead: Effect.Effect<void> = Effect.void
	return world(
		({ call, drop, statusOf, withImage }) =>
			Effect.gen(function* () {
				const { session, image } = yield* withImage
				beforeRead = drop(session)
				expect((yield* call("POST", `/sessions/${session}/fork`, {})).status).toBe(404)
				expect(yield* statusOf(image)).toBe(404)
			}),
		(client) => ({
			...client,
			forSession: (id) => {
				const stub = client.forSession(id)
				return {
					...stub,
					exportForkSnapshot: (...args) =>
						Effect.tap(stub.exportForkSnapshot(...args), () => Effect.suspend(() => beforeRead)),
				}
			},
		}),
	)
})
