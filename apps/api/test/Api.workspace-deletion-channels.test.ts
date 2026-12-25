import { createHmac } from "node:crypto"
import { WORKSPACE_HEADER, WorkspaceId } from "@checkfu/sdk/Schemas"
import { RuntimeContext } from "alchemy/RuntimeContext"
import { ObjectHost, ObjectState } from "alchemy/Workers/ObjectHost"
import type { Stub } from "alchemy/Workers/ObjectHost"
import { storageCallbacks } from "alchemy/Workers/StorageCallbacks"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Ref from "effect/Ref"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import { expect, it } from "vitest"
import { makeApiHandler } from "../src/Http/Router.ts"
import { InboundChannels, InboundChannelsLive } from "../src/Incoming/InboundChannels.ts"
import { InboundChannelVault } from "../src/Incoming/InboundChannelVault.ts"
import { InboundSecrets } from "../src/Incoming/InboundSecrets.ts"
import { makeMemoryObjectStorage } from "../src/MemoryObjectStorage.ts"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import {
	firstWorkspaceDeletionStep,
	runWorkspaceDeletionStep,
} from "../src/Workspaces/WorkspaceDeletion.ts"
import type {
	WorkspaceDeletionServices,
	WorkspaceDeletionStep,
} from "../src/Workspaces/WorkspaceDeletion.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

const Id = Schema.Struct({ id: Schema.String })
const Listed = Schema.Struct({ data: Schema.Array(Schema.Unknown) })
const Channel = Schema.Struct({ id: Schema.String, path: Schema.String })
const idIn = (body: unknown) => Schema.decodeUnknownSync(Id)(body).id
const channelIn = (body: unknown) => Schema.decodeUnknownSync(Channel)(body)
const rowsOf = (body: unknown) => Schema.decodeUnknownSync(Listed)(body).data.length

type Methods = Readonly<Record<string, (...args: ReadonlyArray<unknown>) => Effect.Effect<unknown>>>

/** Hosts every object under its own name, each with storage of its own, as Durable Objects have. */
const objectHost = Effect.gen(function* () {
	const scope = yield* Scope.Scope
	const runtime = yield* RuntimeContext
	const objects = new Map<
		string,
		{
			readonly methods: Methods
			readonly storage: ReturnType<typeof makeMemoryObjectStorage>
			readonly fire: Effect.Effect<void>
		}
	>()
	const layer = Layer.succeed(ObjectHost, {
		declare: (_name, implementation) =>
			Effect.sync(() => {
				const open = (name: string) =>
					Effect.gen(function* () {
						const existing = objects.get(name)
						if (existing !== undefined) {
							return existing.methods
						}
						const storage = makeMemoryObjectStorage()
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
						objects.set(name, { methods, storage, fire })
						return methods
					})
				return {
					getByName: (name: string) =>
						new Proxy<Stub>(
							{},
							{
								get:
									(_target, method: string) =>
									(...args: ReadonlyArray<unknown>) =>
										Effect.flatMap(open(name), (methods) => {
											const call = methods[method]
											return call === undefined
												? Effect.die(new Error(`No method ${method}`))
												: call(...args)
										}),
							},
						),
				}
			}),
	})
	return {
		layer,
		fire: Effect.suspend(() =>
			Effect.forEach([...objects.values()], ({ fire }) => fire, { discard: true }),
		),
		/** Everything one object holds, as text. */
		held: (name: string) =>
			Effect.map(objects.get(name)?.storage.list() ?? Effect.succeed(new Map()), (stored) =>
				JSON.stringify([...stored]),
			),
		names: () => [...objects.keys()],
		/** Takes a channel off its workspace's list, as one made or revoked before the list was kept. */
		unlist: (workspace: string, id: string) =>
			Effect.suspend(() => {
				const drop = objects.get(`directory:${workspace}`)?.methods.drop
				return drop === undefined ? Effect.die(new Error("No directory")) : drop(id)
			}),
	}
})

const inWorld = async (
	body: (world: {
		readonly host: Effect.Success<typeof objectHost>
		readonly channels: NonNullable<typeof InboundChannels.Service>
		readonly replies: Array<string>
		readonly checks: { before: Effect.Effect<void> }
		readonly call: (
			method: string,
			path: string,
			payload?: unknown,
			workspace?: string,
		) => Effect.Effect<{ readonly status: number; readonly body: unknown }>
		readonly deliver: (path: string, secret: string, raw: string) => Effect.Effect<number>
	}) => Effect.Effect<void, never, WorkspaceDeletionServices>,
) => {
	const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
		makeAssistantReply(model, null, "ok", 1, 1),
	)
	const replies: Array<string> = []
	const checks = { before: Effect.void }
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const host = yield* objectHost
				const context = yield* Layer.build(
					InboundChannelsLive.pipe(
						Layer.provide([
							host.layer,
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
								active: () => Effect.succeed("active" as const),
								typing: () => Effect.succeed(false),
								reply: (
									_scope: unknown,
									_source: unknown,
									_address: unknown,
									content: string | { readonly text: string },
								) =>
									Effect.sync(() => {
										replies.push(typeof content === "string" ? content : content.text)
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
				)
				yield* body({
					host,
					channels,
					replies,
					checks,
					call: (method, path, payload, workspace) =>
						Effect.gen(function* () {
							const response = yield* sendRequest(fetch, {
								method,
								path,
								...(payload === undefined ? {} : { body: payload }),
								headers: {
									...AUTH_HEADERS,
									...(workspace === undefined ? {} : { [WORKSPACE_HEADER]: workspace }),
								},
							})
							return { status: response.status, body: yield* Effect.promise(() => response.json()) }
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

type World = Parameters<Parameters<typeof inWorld>[0]>[0]

const message = (id: string, user: string, text: string) =>
	JSON.stringify({
		type: "event_callback",
		api_app_id: "ALOCAL",
		team_id: "TLOCAL",
		event_id: id,
		is_ext_shared_channel: false,
		authorizations: [
			{ team_id: "TLOCAL", user_id: "UBOT", is_bot: true, is_enterprise_install: false },
		],
		event: { type: "message", channel_type: "im", channel: `D${user}`, user, text, ts: id },
	})

const openWorkspace = ({ call }: World, name: string) =>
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
				agent_id: yield* idOf("/v1/agents", { name, model: "gpt-4o-mini" }),
				environment_id: yield* idOf("/v1/environments", { name }),
				application_id: "ALOCAL",
				credential: { vault_id: "vault-fixture", credential_id: "credential-fixture" },
			},
		}
	})

/** A channel with a linked account, a waiting pairing code and a conversation it has answered in. */
const usedChannel = (
	{ call, deliver, host, replies }: World,
	{ workspace, make, target, vault }: Effect.Success<ReturnType<typeof openWorkspace>>,
	user: string,
) =>
	Effect.gen(function* () {
		const secret = `signing-secret-of-${user}`
		const channel = channelIn(
			yield* make("/v1/inbound_channels", { ...target, signing_secret: secret }),
		)
		const at = `/v1/inbound_channels/${channel.id}`
		yield* make(`${at}/identities`, { sender: user, vault_ids: [vault] })
		yield* make(`${at}/pairing_codes`, { vault_ids: [vault] })
		const answered = replies.length + 1
		expect(yield* deliver(channel.path, secret, message("1760000000.000001", user, "Hello"))).toBe(
			200,
		)
		yield* host.fire.pipe(
			Effect.repeat({
				times: 100,
				schedule: Schedule.spaced("100 millis"),
				until: () => replies.length >= answered,
			}),
		)
		expect(replies).toHaveLength(answered)
		const conversations = yield* call("GET", `${at}/conversations`, undefined, workspace)
		expect(rowsOf(conversations.body)).toBe(1)
		expect(yield* host.held(channel.id)).toContain(secret)
		expect(yield* host.held(channel.id)).toContain(user)
		return { ...channel, at, secret, user }
	})

it(
	"erases a deleted workspace's channels, revoked ones too, and nothing of another workspace's",
	{ timeout: 90_000 },
	() =>
		inWorld((world) =>
			Effect.gen(function* () {
				const { call, deliver, host, replies } = world
				const kept = yield* openWorkspace(world, "Kept")
				const gone = yield* openWorkspace(world, "Gone")
				const stays = yield* usedChannel(world, kept, "UKEPT")
				const live = yield* usedChannel(world, gone, "ULIVE")
				const revoked = yield* usedChannel(world, gone, "UREVOKED")
				expect((yield* call("DELETE", revoked.at, undefined, gone.workspace)).status).toBe(200)
				const before = yield* host.held(stays.id)

				expect(yield* call("DELETE", `/v1/workspaces/${gone.workspace}`)).toMatchObject({
					status: 200,
				})
				expect(yield* host.held(stays.id)).toBe(before)
				expect((yield* call("GET", `/v1/workspaces/${gone.workspace}`)).status).toBe(404)
				for (const { id, path, secret, user } of [live, revoked]) {
					const answered = replies.length
					const left = yield* host.held(id)
					for (const text of [user, secret, "vault-fixture", gone.vault, "sess_", "pairing"]) {
						expect(left).not.toContain(text)
					}
					expect(yield* deliver(path, secret, message("1760000000.000002", user, "Again"))).toBe(
						404,
					)
					yield* host.fire
					expect(yield* host.held(id)).toBe(left)
					expect(replies).toHaveLength(answered)
					expect(yield* host.held(`directory:${gone.workspace}`)).not.toContain(id)
				}
				const sessions = yield* (yield* TenantClient).forTenant(gone.workspace).pageListingRows(
					{
						kind: "session",
						workspace_id: gone.workspace,
						agent_id: null,
						order: "asc",
						include_archived: true,
					},
					undefined,
					10,
				)
				expect(sessions).toEqual([])

				expect(yield* call("GET", stays.at, undefined, kept.workspace)).toMatchObject({
					status: 200,
					body: { id: stays.id },
				})
				for (const list of ["conversations", "identities"]) {
					const page = yield* call("GET", `${stays.at}/${list}`, undefined, kept.workspace)
					expect(rowsOf(page.body), list).toBe(1)
				}
			}),
		),
)

it(
	"goes on where a deletion was cut, and stays erasing until every channel has confirmed",
	{ timeout: 90_000 },
	() =>
		inWorld((world) =>
			Effect.gen(function* () {
				const { channels, host } = world
				const gone = yield* openWorkspace(world, "Cut")
				const channel = yield* usedChannel(world, gone, "UCUT")
				const { directory } = yield* TenantClient
				yield* directory.beginWorkspaceErasure(gone.workspace, false)
				const status = Effect.map(directory.getWorkspace(gone.workspace), (row) => row?.status)
				let page: WorkspaceDeletionStep | null = firstWorkspaceDeletionStep(gone.workspace)
				const step = (saved: WorkspaceDeletionStep, service: typeof channels) =>
					runWorkspaceDeletionStep(saved).pipe(Effect.provideService(InboundChannels, service))
				while (page !== null && page.phase !== "channels") {
					page = yield* step(page, channels)
				}
				if (page === null) {
					throw new Error("The deletion has no page for channels")
				}
				const lost = Effect.die(new Error("lost reply"))
				for (const erasePage of [
					() => lost,
					(...args: Parameters<typeof channels.erasePage>) =>
						Effect.andThen(channels.erasePage(...args), lost),
				]) {
					const cut = yield* Effect.exit(step(page, { ...channels, erasePage }))
					expect(Exit.isFailure(cut)).toBe(true)
					expect(yield* status).toBe("erasing")
				}
				while (page !== null) {
					page = yield* step(page, channels)
				}
				expect(yield* status).toBe("erased")
				expect(yield* host.held(channel.id)).not.toContain(channel.user)
			}),
		),
)

it.each(["vaults", "records"] as const)(
	"erases the channels of a deletion an earlier walk saved at its %s page",
	{ timeout: 90_000 },
	(phase) =>
		inWorld((world) =>
			Effect.gen(function* () {
				const { channels, host } = world
				const gone = yield* openWorkspace(world, "Upgraded")
				const channel = yield* usedChannel(world, gone, "UOLD")
				const { directory } = yield* TenantClient
				yield* directory.beginWorkspaceErasure(gone.workspace, false)
				const step = (saved: WorkspaceDeletionStep) =>
					runWorkspaceDeletionStep(saved).pipe(Effect.provideService(InboundChannels, channels))
				let page = yield* step({
					workspace_id: gone.workspace,
					phase,
					after: null,
					step: 7,
					walk: 2,
				})
				expect(page).toMatchObject({ phase: "runs", step: 8, walk: 3 })
				while (page !== null) {
					page = yield* step(page)
				}
				expect((yield* directory.getWorkspace(gone.workspace))?.status).toBe("erased")
				const left = yield* host.held(channel.id)
				expect(left).not.toContain(channel.user)
				expect(left).not.toContain(channel.secret)
			}),
		),
)

it(
	"stores nothing of a channel whose creation is under way when its workspace is deleted",
	{ timeout: 90_000 },
	() =>
		inWorld((world) =>
			Effect.gen(function* () {
				const { call, checks, host } = world
				const gone = yield* openWorkspace(world, "Late")
				const reached = Promise.withResolvers<void>()
				const go = Promise.withResolvers<void>()
				checks.before = Effect.andThen(
					Effect.sync(() => reached.resolve()),
					Effect.promise(() => go.promise),
				)
				const pending = yield* Effect.forkChild(
					call(
						"POST",
						"/v1/inbound_channels",
						{ ...gone.target, signing_secret: "late-signing-secret" },
						gone.workspace,
					),
				)
				yield* Effect.promise(() => reached.promise)
				expect((yield* call("DELETE", `/v1/workspaces/${gone.workspace}`)).status).toBe(200)
				go.resolve()
				expect((yield* Fiber.join(pending)).status).toBe(404)
				for (const name of host.names()) {
					expect(yield* host.held(name), name).not.toContain("late-signing-secret")
				}
			}),
		),
)

it.each(["live", "revoked"])(
	"erases a %s channel its workspace does not list, once it is revoked by id",
	{ timeout: 90_000 },
	(state) =>
		inWorld((world) =>
			Effect.gen(function* () {
				const { call, host } = world
				const gone = yield* openWorkspace(world, "Unlisted")
				const channel = yield* usedChannel(world, gone, "UOLD")
				const revoke = Effect.map(
					call("DELETE", channel.at, undefined, gone.workspace),
					({ status }) => status,
				)
				if (state === "revoked") {
					expect(yield* revoke).toBe(200)
				}
				yield* host.unlist(gone.workspace, channel.id)
				expect(yield* host.held(`directory:${gone.workspace}`)).not.toContain(channel.id)
				expect(yield* host.held(channel.id)).toContain(channel.user)

				expect(yield* revoke).toBe(200)
				expect((yield* call("DELETE", `/v1/workspaces/${gone.workspace}`)).status).toBe(200)
				const left = yield* host.held(channel.id)
				for (const text of [channel.user, channel.secret, "vault-fixture", "sess_"]) {
					expect(left).not.toContain(text)
				}
			}),
		),
)
