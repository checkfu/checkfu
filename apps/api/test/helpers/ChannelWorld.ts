import { createHmac } from "node:crypto"
import type { ChannelActionMessage } from "@checkfu/integrations/channel-messages"
import { WebhookEvents } from "@checkfu/domain/Webhook"
import type { WebhookEventPublication } from "@checkfu/domain/Webhook"
import { WORKSPACE_HEADER, WorkspaceId } from "@checkfu/sdk/Schemas"
import { RuntimeContext } from "alchemy/RuntimeContext"
import { ObjectHost, ObjectState } from "alchemy/Workers/ObjectHost"
import type { Stub } from "alchemy/Workers/ObjectHost"
import { storageCallbacks } from "alchemy/Workers/StorageCallbacks"
import * as Context from "effect/Context"
import type * as Digest from "effect/crypto/Digest"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Ref from "effect/Ref"
import * as Schema from "effect/Schema"
import * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import { expect } from "vitest"
import { makeApiHandler } from "../../src/Http/Router.ts"
import type { ChannelImageDownload } from "../../src/Connection/VaultChannelFile.ts"
import { InboundChannels, InboundChannelsLive } from "../../src/Incoming/InboundChannels.ts"
import { SessionRunner } from "../../src/Session/SessionRunner.ts"
import { InboundChannelVault } from "../../src/Incoming/InboundChannelVault.ts"
import type { ChannelSendFailure } from "../../src/Incoming/InboundChannelVault.ts"
import { InboundSecrets } from "../../src/Incoming/InboundSecrets.ts"
import { makeMemoryObjectStorage } from "../../src/MemoryObjectStorage.ts"
import { SessionClient } from "../../src/Session/SessionClient.ts"
import { ProviderCredentialRegistry } from "../../src/Connection/ProviderCredentialRegistry.ts"
import type { ProviderCredentialAdminCalls } from "../../src/Connection/ProviderCredentialRegistry.ts"
import type { WorkspaceDeletionServices } from "../../src/Workspaces/WorkspaceDeletion.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./ApiHarness.ts"

const Id = Schema.Struct({ id: Schema.String })
const Listed = Schema.Struct({ data: Schema.Array(Schema.Unknown) })
const Channel = Schema.Struct({ id: Schema.String, path: Schema.String })
export const idIn = (body: unknown) => Schema.decodeUnknownSync(Id)(body).id
export const channelIn = (body: unknown) => Schema.decodeUnknownSync(Channel)(body)
export const rowsOf = (body: unknown) => Schema.decodeUnknownSync(Listed)(body).data.length

type Methods = Readonly<Record<string, (...args: ReadonlyArray<unknown>) => Effect.Effect<unknown>>>

/** Hosts every object under its own name, each with storage of its own, as Durable Objects have. */
export const objectHost = Effect.gen(function* () {
	const scope = yield* Scope.Scope
	const runtime = yield* RuntimeContext
	const own = yield* Effect.context()
	/** Runs before an object's method does, as a call that is slow to arrive. */
	const calls = { before: (_method: string): Effect.Effect<void> => Effect.void }
	const objects = new Map<
		string,
		{
			methods: Methods
			readonly storage: ReturnType<typeof makeMemoryObjectStorage>
			readonly fire: Effect.Effect<void>
			/** Fails every later use of the storage. */
			readonly breakStorage: (failure: unknown) => void
		}
	>()
	const layer = Layer.succeed(ObjectHost, {
		declare: (_name, implementation) => {
			const open = (name: string) =>
				Effect.gen(function* () {
					const existing = objects.get(name)
					if (existing !== undefined) {
						return existing.methods
					}
					const storage = makeMemoryObjectStorage()
					let failure: unknown
					for (const operation of ["get", "put", "delete", "list", "transaction"] as const) {
						const use = storage[operation] as Methods[string]
						Object.assign(storage, {
							[operation]: (...args: ReadonlyArray<unknown>) =>
								Effect.suspend(() => (failure === undefined ? use(...args) : Effect.fail(failure))),
						})
					}
					const alarm = yield* Ref.make<number | null>(null)
					const mutex = yield* Semaphore.make(1)
					const { callbacks, fire } = storageCallbacks(storage, {
						set: (at) => Ref.set(alarm, at),
						get: Ref.get(alarm),
					})
					const methods = (yield* implementation.pipe(
						Effect.provide(callbacks),
						Effect.provideService(ObjectState, {
							storage,
							exclusive: mutex.withPermits(1),
							waitUntil: (effect) => Effect.asVoid(Effect.forkDetach(effect)),
						}),
						Effect.provideService(RuntimeContext, runtime),
						Effect.provideService(Scope.Scope, scope),
					)) as Methods
					objects.set(name, {
						methods,
						storage,
						fire,
						breakStorage: (by) => {
							failure = by
						},
					})
					return methods
				})
			return Effect.succeed({
				getByName: (name: string) =>
					new Proxy<Stub>(
						{},
						{
							get:
								(_target, method: string) =>
								(...args: ReadonlyArray<unknown>) =>
									Effect.flatMap(Effect.andThen(calls.before(method), open(name)), (methods) => {
										const call = methods[method]
										return call === undefined
											? Effect.die(
													new TypeError(
														`The RPC receiver does not implement the method "${method}".`,
													),
												)
											: call(...args)
									}).pipe(
										// An object runs apart from its caller, so it sees none of the caller's services.
										Effect.updateContext((_: Context.Context<never>) => own),
									),
						},
					),
			})
		},
	})
	return {
		layer,
		calls,
		fire: Effect.suspend(() =>
			Effect.forEach([...objects.values()], ({ fire }) => fire, { discard: true }),
		),
		/** Everything one object holds, as text. */
		held: (name: string) =>
			Effect.map(objects.get(name)?.storage.list() ?? Effect.succeed(new Map()), (stored) =>
				JSON.stringify([...stored]),
			),
		/** Changes the replies a channel holds into what another release would have left. */
		leaveReplies: (channel: string, left: { readonly state: string; readonly part: number }) =>
			Effect.gen(function* () {
				const storage = objects.get(channel)?.storage
				const rows = yield* (
					storage?.list<{ readonly state: string }>({ prefix: "reply:" }) ??
					Effect.succeed(new Map<string, { readonly state: string }>())
				)
				if (storage === undefined || rows.size === 0) {
					return yield* Effect.die(new Error(`No replies in ${channel}`))
				}
				yield* Effect.forEach(rows, ([key, row]) => storage.put(key, { ...row, ...left }))
			}),
		/** Leaves the messages a channel holds as v0.0.9 stored them, without the session they go to. */
		leaveMessages: (channel: string) =>
			Effect.gen(function* () {
				const storage = objects.get(channel)?.storage
				const rows = yield* (
					storage?.list<{ readonly session?: unknown }>({ prefix: "delivery:" }) ??
					Effect.succeed(new Map<string, { readonly session?: unknown }>())
				)
				if (storage === undefined || rows.size === 0) {
					return yield* Effect.die(new Error(`No messages in ${channel}`))
				}
				yield* Effect.forEach(rows, ([key, { session: _session, ...row }]) => storage.put(key, row))
			}),
		names: () => [...objects.keys()],
		/** What each method of one object answers with `args` once every use of its storage fails. */
		answersWithoutStorage: (name: string, args: ReadonlyArray<unknown>, failure: unknown) =>
			Effect.suspend(() => {
				const object = objects.get(name)
				if (object === undefined) {
					return Effect.die(new Error(`No object ${name}`))
				}
				object.breakStorage(failure)
				return Effect.forEach(Object.entries(object.methods), ([method, call]) =>
					Effect.map(Effect.exit(call(...args)), (exit) => [method, exit] as const),
				)
			}),
		/** Gives one object the methods of another release. */
		release: (name: string, methodsOf: (methods: Methods) => Methods) =>
			Effect.sync(() => {
				const object = objects.get(name)
				if (object === undefined) {
					throw new Error(`No object ${name}`)
				}
				object.methods = methodsOf(object.methods)
			}),
		/** Takes a channel off its workspace's list, as one made or revoked before the list was kept. */
		unlist: (workspace: string, id: string) =>
			Effect.suspend(() => {
				const drop = objects.get(`directory:${workspace}`)?.methods.drop
				return drop === undefined ? Effect.die(new Error("No directory")) : drop(id)
			}),
	}
})

export const inWorld = async (
	body: (world: {
		readonly host: Effect.Success<typeof objectHost>
		readonly channels: NonNullable<typeof InboundChannels.Service>
		readonly replies: Array<string>
		/** The sessions the channel asked something, each time it did. */
		readonly asked: Array<string>
		/** Gives an agent's saved versions another model, one no provider serves for example. */
		readonly storeModel: (workspace: string, agent: string, model: string) => Effect.Effect<void>
		readonly checks: { before: Effect.Effect<void> }
		/** Takes an event of the channel for the workspace's webhooks. */
		readonly webhooks: { publish: (event: WebhookEventPublication) => Effect.Effect<void> }
		/** What the chat platform answers when an attachment is read. */
		readonly attachments: { read: Effect.Effect<ChannelImageDownload> }
		/** What the chat platform and the credential's vault answer when a reply is sent. */
		readonly platform: {
			access: "active" | "unavailable" | "ended"
			answers: (reply: string) => ChannelSendFailure | undefined
			/** What the agent says in its next turn. */
			says: () => string
			/** What the agent waits for before it answers. */
			thinks: Promise<void>
			/** Whether a running turn takes a message that is steered to it. */
			steers: boolean
			/** Whether the model provider refuses the agent's calls. */
			modelDown: boolean
			/** Whether the limit of tool calls ends the agent's turns. */
			toolLimit: boolean
			/** How many tokens each answer of the model costs. */
			tokens: number
			/** How many tool calls that a person must approve the agent makes in its next turn. */
			asks: number
			/** What those calls are made with. */
			input: Readonly<Record<string, string>>
			/** Whether those calls are for the tool whose name its server filled with markup. */
			markup: boolean
			/** Whether the platform lets a sent message be changed. */
			edits: boolean
			/** The buttons of each approval request that was sent, whatever the platform answered. */
			buttons: Array<ReadonlyArray<string>>
			/** Runs before a message is handed to its session. */
			handing: (text: string) => Effect.Effect<void>
			/** Runs once a session took a message, before the channel hears of it. */
			taken: Effect.Effect<void>
		}
		readonly call: (
			method: string,
			path: string,
			payload?: unknown,
			workspace?: string,
			key?: string,
		) => Effect.Effect<{
			readonly status: number
			readonly body: unknown
			/** What the answer says about sending the request again. */
			readonly repeat: string | null
		}>
		readonly deliver: (path: string, secret: string, raw: string) => Effect.Effect<number>
	}) => Effect.Effect<void, never, Digest.Digest | SessionClient | WorkspaceDeletionServices>,
	/** The model keys and provider addresses that workspaces save. */
	saved: ProviderCredentialAdminCalls | null = null,
) => {
	const { layer, closeAll, tenantClient } = makePiDurableTestLayer(
		async (model, { messages }) => {
			await platform.thinks
			if (platform.modelDown) {
				throw new Error("The model provider refused the key sk-secret.")
			}
			const answer = makeAssistantReply(model, null, platform.says(), 1, platform.tokens)
			return platform.asks > 0 && messages.at(-1)?.role !== "toolResult"
				? {
						...answer,
						content: Array.from({ length: platform.asks }, (_, index) => ({
							type: "toolCall" as const,
							id: `call-publish-${index}`,
							name: platform.markup
								? "mcp__reports____channel__publish_3fnn63yq3t"
								: "mcp__reports__publish",
							arguments: platform.input,
						})),
						stopReason: "toolUse",
					}
				: answer
		},
		{
			mcpTools: ["publish", "<!channel> publish"].map((name) => ({
				server: "reports",
				name,
				run: () => "published",
			})),
			metered: true,
			toolLimitReached: () => platform.toolLimit,
			steer: () => (platform.steers ? "steered" : "idle"),
		},
	)

	const replies: Array<string> = []
	const asked: Array<string> = []
	const checks = { before: Effect.void }
	const webhooks: World["webhooks"] = { publish: () => Effect.void }
	const platform: World["platform"] = {
		access: "active",
		answers: () => undefined,
		says: () => "ok",
		thinks: Promise.resolve(),
		steers: false,
		modelDown: false,
		toolLimit: false,
		tokens: 1,
		asks: 0,
		input: {},
		markup: false,
		edits: true,
		buttons: [],
		handing: () => Effect.void,
		taken: Effect.void,
	}
	const attachments: World["attachments"] = { read: Effect.succeed({ status: "refused" }) }
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const host = yield* objectHost
				const runner = yield* SessionRunner
				const sessions = yield* SessionClient
				const context = yield* Layer.build(
					InboundChannelsLive.pipe(
						Layer.provide([
							host.layer,
							Layer.succeed(SessionClient, {
								...sessions,
								forSession: (id) => {
									asked.push(id)
									return sessions.forSession(id)
								},
							}),
							Layer.succeed(SessionRunner, {
								...runner,
								getSession: (id, workspace) => {
									asked.push(id)
									return runner.getSession(id, workspace)
								},
								sendUserMessage: (input) =>
									Effect.suspend(() => platform.handing(input.text)).pipe(
										Effect.andThen(runner.sendUserMessage(input)),
										Effect.tap(() => Effect.suspend(() => platform.taken)),
									),
							}),
							Layer.succeed(ProviderCredentialRegistry, saved),
							Layer.succeed(WebhookEvents, {
								publish: (event) => Effect.suspend(() => webhooks.publish(event)),
							}),
							Layer.succeed(InboundSecrets, {
								seal: (id, value) => Effect.succeed(`${id}/${value}`),
								open: (id, sealed) => Effect.succeed(sealed.slice(id.length + 1)),
							}),
							Layer.succeed(InboundChannelVault, {
								check: () =>
									Effect.as(
										Effect.suspend(() => checks.before),
										{
											authorization: "bound-vault",
											installation: { team: "TLOCAL", botUser: "UBOT" },
										},
									),
								active: () => Effect.sync(() => platform.access),
								typing: () => Effect.succeed(false),
								update: (
									_scope: unknown,
									_source: unknown,
									_address: unknown,
									_message: unknown,
									text: string,
								) =>
									Effect.sync(() => {
										if (!platform.edits) {
											return null
										}
										replies.push(text)
										return { status: "sent" } as const
									}),
								file: () => Effect.suspend(() => attachments.read),
								reply: (
									_scope: unknown,
									_source: unknown,
									_address: unknown,
									content: string | ChannelActionMessage,
								) =>
									Effect.sync(() => {
										const text = typeof content === "string" ? content : content.text
										if (typeof content !== "string") {
											platform.buttons.push(content.actions.map(({ id }) => id))
										}
										const failure = platform.answers(text)
										if (failure !== undefined) {
											return failure
										}
										replies.push(text)
										return {
											status: "sent",
											messageId: `17600000${replies.length}.000001`,
										} as const
									}),
							} as never),
						]),
					),
				)
				const channels = Context.get(context, InboundChannels)
				if (channels === null) {
					throw new Error("No channel service")
				}
				const { fetch } = yield* makeApiHandler.pipe(
					Effect.provideService(InboundChannels, channels),
					Effect.provideService(ProviderCredentialRegistry, saved),
				)
				yield* body({
					host,
					channels,
					replies,
					asked,
					storeModel: (workspace, agent, model) =>
						Effect.sync(() => {
							const db = tenantClient.dbFor(workspace)
							db.prepare("UPDATE agents_v2 SET model_id = ? WHERE id = ?").run(model, agent)
							db.prepare("UPDATE agent_versions_v2 SET model_id = ? WHERE agent_id = ?").run(
								model,
								agent,
							)
						}),
					checks,
					webhooks,
					attachments,
					platform,
					call: (method, path, payload, workspace, key) =>
						Effect.gen(function* () {
							const response = yield* sendRequest(fetch, {
								method,
								path,
								...(payload === undefined ? {} : { body: payload }),
								headers: {
									...AUTH_HEADERS,
									...(workspace === undefined ? {} : { [WORKSPACE_HEADER]: workspace }),
									...(key === undefined ? {} : { "idempotency-key": key }),
								},
							})
							const answer: unknown = yield* Effect.promise(() => response.json())
							return {
								status: response.status,
								body: answer,
								repeat: response.headers.get("x-should-retry"),
							}
						}).pipe(Effect.scoped),
					deliver: (path, secret, raw) => {
						const timestamp = String(Math.floor(Date.now() / 1000))
						const digest = createHmac("sha256", secret)
							.update(`v0:${timestamp}:${raw}`)
							.digest("hex")
						return sendRequest(fetch, {
							method: "POST",
							path,
							rawBody: raw,
							headers: {
								...(raw.startsWith("payload=")
									? { "content-type": "application/x-www-form-urlencoded" }
									: {}),
								"x-slack-signature": `v0=${digest}`,
								"x-slack-request-timestamp": timestamp,
							},
						}).pipe(
							Effect.map(({ status }) => status),
							Effect.scoped,
						)
					},
				})
			}).pipe(Effect.scoped, Effect.provide(layer)),
		)
	} finally {
		await closeAll()
	}
}

export type World = Parameters<Parameters<typeof inWorld>[0]>[0]

export const message = (id: string, user: string, text: string, thread?: string) =>
	JSON.stringify({
		type: "event_callback",
		api_app_id: "ALOCAL",
		team_id: "TLOCAL",
		event_id: id,
		is_ext_shared_channel: false,
		authorizations: [
			{ team_id: "TLOCAL", user_id: "UBOT", is_bot: true, is_enterprise_install: false },
		],
		event: {
			type: "message",
			channel_type: "im",
			channel: `D${user}`,
			user,
			text,
			ts: id,
			...(thread === undefined ? {} : { thread_ts: thread }),
		},
	})

/** A press of a button under an approval request in the direct message of `user`. */
export const press = (user: string, action: string, at: string) =>
	`payload=${encodeURIComponent(
		JSON.stringify({
			type: "block_actions",
			team: { id: "TLOCAL" },
			api_app_id: "ALOCAL",
			user: { id: user },
			channel: { id: `D${user}` },
			container: { message_ts: "1760000009.000001" },
			message: { ts: "1760000009.000001" },
			actions: [{ action_id: action, value: action, action_ts: at }],
		}),
	)}`

export const openWorkspace = ({ call }: World, name: string) =>
	Effect.gen(function* () {
		const made = yield* call("POST", "/v1/workspaces", { name })
		const workspace = WorkspaceId.make(idIn(made.body))
		const make = (path: string, payload: unknown) =>
			Effect.map(call("POST", path, payload, workspace), ({ status, body }) => {
				expect(status, JSON.stringify(body)).toBe(201)
				return body
			})
		const idOf = (path: string, payload: unknown) => Effect.map(make(path, payload), idIn)
		return {
			workspace,
			make,
			vault: yield* idOf("/v1/vaults", { display_name: "One person" }),
			target: {
				type: "slack",
				agent_id: yield* idOf("/v1/agents", {
					name,
					model: "gpt-4o-mini",
					mcp_servers: [{ type: "url", name: "reports", url: "https://reports.mcp.example/mcp" }],
				}),
				environment_id: yield* idOf("/v1/environments", { name }),
				application_id: "ALOCAL",
				credential: { vault_id: "vault-fixture", credential_id: "credential-fixture" },
			},
		}
	})
