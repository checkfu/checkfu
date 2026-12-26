import { AutomationId, McpEventRegistration } from "@checkfu/domain/Automation"
import { CredentialId, VaultId } from "@checkfu/domain/Vault"
import {
	DEFAULT_WORKSPACE_ID,
	OAuthClientId,
	ProviderCredentialId,
	WORKSPACE_HEADER,
	WebhookDeliveryId,
	WebhookEventId,
	WebhookId,
	WorkspaceId,
} from "@checkfu/sdk/Schemas"
import { RuntimeContext } from "alchemy/RuntimeContext"
import { ObjectHost, ObjectState } from "alchemy/Workers/ObjectHost"
import type { Stub } from "alchemy/Workers/ObjectHost"
import { storageCallbacks } from "alchemy/Workers/StorageCallbacks"
import * as Clock from "effect/Clock"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import { expect, it } from "vitest"
import { OAuthClientRegistry } from "../src/Connection/OAuthClientRegistry.ts"
import { ProviderCredentialRegistry } from "../src/Connection/ProviderCredentialRegistry.ts"
import { makeApiHandler } from "../src/Http/Router.ts"
import { INBOUND_REGISTRATION_ORIGIN_ENV } from "../src/Incoming/Inbound.ts"
import { InboundObjectsLive } from "../src/Incoming/InboundObjects.ts"
import { InboundSecrets } from "../src/Incoming/InboundSecrets.ts"
import { InboundSubscription } from "../src/Incoming/InboundSubscription.ts"
import { McpEventDiscovery } from "../src/Incoming/McpEventDiscovery.ts"
import { McpEventIngress, makeMcpEventIngress } from "../src/Incoming/McpEventIngress.ts"
import { makeMcpEventProfileLookup, McpEventProfiles } from "../src/Incoming/McpEventProfile.ts"
import { McpEventRunnerLive } from "../src/Incoming/McpEventRunner.ts"
import { McpEventSigning } from "../src/Incoming/McpEventSigning.ts"
import { makeMemoryObjectStorage } from "../src/MemoryObjectStorage.ts"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import { WebhookDeliveryStore } from "../src/Webhooks/WebhookDeliveryStore.ts"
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
import { compileMcpEventProfileYaml } from "./helpers/McpEventProfileYaml.ts"
import { makeOAuthClientTestStore } from "./helpers/OAuthClientTestStore.ts"
import { makeProviderCredentialTestStore } from "./helpers/ProviderCredentialTestStore.ts"

const idOf = (body: unknown) =>
	Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }))(body).id

const EVENT_SERVER = "https://events.example.com/mcp"
const eventProfile = compileMcpEventProfileYaml(`
format: 1
id: event-fixture
name: Event fixture
reference:
  domain: events.example.com
  categories: [email]
  sources:
    mcp:
      read: "2026-12-11"
      from: [https://docs.events.example.com/mcp-events]
  credentials:
    token:
      type: secret
      label: Token
      fields: [{ id: token, label: Token, secret: true }]
  surfaces:
    mcp:
      url: ${EVENT_SERVER}
      accepts:
        - credential: token
          send: { header: Authorization, value: "Bearer {token}" }
      events:
        delivery: webhook
        capability_advertisement: true
        signing: standard_webhooks
        challenge: signed_body
        subscription_header: x-mcp-subscription-id
        replay: unsupported
        lease: { renewable: true, default_ttl_seconds: 3600, max_ttl_seconds: 86400 }
        reconciliation:
          matching_tuple_resubscribe: true
          source: https://docs.events.example.com/mcp-events#idempotency
        arguments:
          max_bytes: 4096
          max_depth: 4
          max_nodes: 64
          editor_hints: [{ name: record.changed }]
`)

interface McpServer {
	/** What the server answers when it is asked to end a subscription. */
	answer: Effect.Effect<{ readonly removed: boolean }>
}

/** Holds a creation back: `reached` once it waits, and it goes on after `release`. */
const makeGate = () => {
	const reached = Promise.withResolvers<void>()
	const released = Promise.withResolvers<void>()
	return {
		reached: reached.promise,
		release: () => released.resolve(),
		wait: () => {
			reached.resolve()
			return released.promise
		},
	}
}

interface LateCreations {
	provider: ReturnType<typeof makeGate> | null
	client: ReturnType<typeof makeGate> | null
	endpoint: ReturnType<typeof makeGate> | null
	subscription: ReturnType<typeof makeGate> | null
}

const makeWorld = () => {
	const late: LateCreations = {
		provider: null,
		client: null,
		endpoint: null,
		subscription: null,
	}
	const keys = makeProviderCredentialTestStore(async () => {
		await late.provider?.wait()
		return Response.json({ data: [] })
	})
	const clients = makeOAuthClientTestStore()
	const endpoints = makeMemoryObjectStorage()
	const base = makePiDurableTestLayer(async (model) =>
		makeAssistantReply(model, null, "unused", 1, 1),
	)
	const objectHost = Effect.gen(function* () {
		const mutex = yield* Semaphore.make(1)
		const scope = yield* Scope.Scope
		const runtime = yield* RuntimeContext
		const { callbacks } = storageCallbacks(endpoints, {
			set: () => Effect.void,
			get: Effect.succeed(null),
		})
		return Layer.succeed(ObjectHost, {
			declare: (_name, implementation) =>
				Effect.map(
					implementation.pipe(
						Effect.provide(callbacks),
						Effect.provideService(ObjectState, {
							storage: endpoints,
							exclusive: mutex.withPermits(1),
							waitUntil: (effect) => Effect.asVoid(Effect.forkDetach(effect)),
						}),
						Effect.provideService(RuntimeContext, runtime),
						Effect.provideService(Scope.Scope, scope),
					),
					(methods) => ({ getByName: () => methods as Stub }),
				),
		})
	})
	/** The registrations that vendors were asked to end, with whether the vault was still there. */
	const ended: Array<{ readonly id: string; readonly vaults: number }> = []
	/** The workspaces for which an MCP server was asked for a subscription. */
	const leased: Array<string> = []
	const server: McpServer = { answer: Effect.never }
	return { keys, clients, endpoints, base, objectHost, ended, leased, server, late }
}
type World = ReturnType<typeof makeWorld>

type Call = (
	method: string,
	path: string,
	payload?: unknown,
	workspace?: string,
) => Effect.Effect<{ readonly status: number; readonly body: unknown }>

const inWorld = async (
	body: (call: Call, world: World) => Effect.Effect<void, never, WorkspaceDeletionServices>,
) => {
	const world = makeWorld()
	const registries = Layer.mergeAll(
		Layer.succeed(ProviderCredentialRegistry, world.keys.registry),
		Layer.succeed(OAuthClientRegistry, {
			...world.clients.registry,
			createOAuthClient: (...args) =>
				Effect.andThen(
					Effect.promise(async () => world.late.client?.wait()),
					world.clients.registry.createOAuthClient(...args),
				),
		}),
	)
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const tenants = yield* TenantClient
				const asked = (id: string, workspaceId: string) =>
					Effect.map(
						tenants
							.forTenant(workspaceId)
							.listVaults({ workspace_id: workspaceId, include_archived: true, order: "asc" }),
						({ data }) => {
							world.ended.push({ id, vaults: data.length })
						},
					)
				const inbound = yield* Layer.build(
					InboundObjectsLive.pipe(
						Layer.provide([
							yield* world.objectHost,
							Layer.succeed(InboundSecrets, {
								seal: (id, value) =>
									Effect.as(
										Effect.promise(async () => world.late.endpoint?.wait()),
										`${id}/${value}`,
									),
								open: (id, sealed) => Effect.succeed(sealed.slice(id.length + 1)),
							}),
							Layer.succeed(InboundSubscription, {
								origin: "https://hooks.example.com",
								operations: {
									remove: (
										scope: { readonly workspaceId: string },
										_source: string,
										sent: { readonly id: string },
									) =>
										Effect.andThen(
											asked(sent.id, scope.workspaceId),
											Effect.die(new Error("The vendor failed with secret-in-the-answer.")),
										),
								},
							} as never),
						]),
					),
				)
				const signing = Redacted.make(`whsec_${btoa("0123456789abcdef0123456789abcdef")}`)
				const events = yield* Layer.build(
					Layer.effect(
						McpEventIngress,
						makeMcpEventIngress(() => Effect.succeed("revision")),
					).pipe(
						Layer.provide(McpEventRunnerLive),
						Layer.provide([
							Layer.succeed(McpEventSigning, () => Effect.succeed(signing)),
							Layer.succeed(McpEventDiscovery, () =>
								Effect.as(
									Effect.promise(async () => world.late.subscription?.wait()),
									{ status: "listed", events: ["record.changed"] },
								),
							),
							Layer.succeed(McpEventProfiles, makeMcpEventProfileLookup([eventProfile])),
							ConfigProvider.layer(
								ConfigProvider.fromEnv({
									env: { [INBOUND_REGISTRATION_ORIGIN_ENV]: "https://hooks.example.com" },
								}),
							),
							Layer.succeed(McpEventRegistration, {
								lease: ({ configuration }) =>
									Effect.sync(() => {
										world.leased.push(configuration.workspace_id)
										return { lease: null }
									}),
								remove: ({ configuration, remote_id }) =>
									Effect.andThen(asked(remote_id, configuration.workspace_id), world.server.answer),
							}),
						]),
					),
				)
				const shared = Context.merge(inbound, events)
				const { fetch } = yield* makeApiHandler.pipe(Effect.provide(shared))
				yield* body(
					(method, path, payload, workspace) =>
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
						}),
					world,
				).pipe(Effect.provide(shared))
			}).pipe(Effect.scoped, Effect.provide(base(world, registries))),
		)
	} finally {
		await world.base.closeAll()
		world.keys.close()
		world.clients.close()
	}
}
const base = (world: World, registries: Layer.Layer<never>) =>
	world.base.layer.pipe(Layer.provideMerge(registries))

const populate = (call: Call, world: World, name: string) =>
	Effect.gen(function* () {
		const workspace = WorkspaceId.make(idOf((yield* call("POST", "/v1/workspaces", { name })).body))
		const make = (path: string, payload: unknown) =>
			Effect.gen(function* () {
				const made = yield* call("POST", path, payload, workspace)
				expect(made.status, JSON.stringify(made.body)).toBe(201)
				return idOf(made.body)
			})
		const tenant = (yield* TenantClient).forTenant(workspace)
		const vault = yield* make("/v1/vaults", { display_name: name })
		// More keys than one page erases, and one that was deleted before.
		const keys = yield* Effect.forEach(Array.from({ length: 27 }), (_, index) =>
			make("/v1/provider_credentials", {
				provider: "openai",
				display_name: `${name} key ${index}`,
				metadata: { owner: name },
				key: `sk-key-of-${name}`,
			}),
		)
		const key = keys[0] ?? ""
		expect(
			(yield* call("DELETE", `/v1/provider_credentials/${key}`, undefined, workspace)).status,
		).toBe(200)
		const client = yield* make("/v1/oauth_clients", {
			service: "github",
			client_id: `client-of-${name}`,
			client_secret: `secret-of-${name}`,
		})
		yield* world.clients.registry.recordConnectSignIn(workspace, OAuthClientId.make(client), {
			failure: "token_refused",
			updated_at: null,
		})
		const automation = yield* make("/v1/automations", {
			name: "Listen",
			start: "end",
			nodes: { end: { type: "end", result: "done" } },
		})
		const endpoint = yield* make("/v1/inbound_bindings", {
			type: "webhook",
			automation_id: automation,
			metadata: { owner: name },
		})
		const registered = yield* make("/v1/inbound_bindings", {
			type: "webhook",
			automation_id: automation,
			metadata: { owner: name },
		})
		const credential = { vault_id: vault, credential_id: "cred_registered" }
		yield* world.endpoints.put(`binding:${registered}`, {
			workspace_id: workspace,
			metadata: { owner: name },
			type: "github",
			account: null,
			automation_id: automation,
			event: "issues.opened",
			sealed: `${registered}/signing-secret-of-${name}`,
			pendingUntil: null,
			registration: {
				status: "registered",
				attempt: "hook_attempt",
				startedAt: 1,
				id: `registration-of-${name}`,
				expiresAt: null,
				receiverUrl: `https://hooks.example.com/v1/incoming/${registered}`,
				config: { credential, events: ["issues"] },
			},
		})
		const subscription = `inb_subscription_of_${name}`
		const remote_id = `lease-of-${name}`
		yield* tenant.configureMcpEventSubscription({
			id: subscription,
			configuration: {
				workspace_id: workspace,
				automation_id: AutomationId.make(automation),
				vault_id: VaultId.make(vault),
				credential_id: CredentialId.make(credential.credential_id),
				credential_revision: "revision",
				address: "https://mcp.example.com/mcp",
				callback_url: `https://hooks.example.com/v1/incoming/${subscription}`,
				event: "record.changed",
				arguments_json: "{}",
				reconcile_by_subscribe: false,
			},
		})
		yield* tenant.claimMcpEventLease({ id: subscription, expected_attempt: 0 })
		yield* tenant.settleMcpEventLease({
			id: subscription,
			attempt: 1,
			lease: { remote_id, refresh_before: (yield* Clock.currentTimeMillis) + 3_600_000 },
		})
		expect(yield* tenant.getMcpEventSubscription(subscription)).toMatchObject({
			status: "active",
			lease: { remote_id },
		})
		const webhook = WebhookId.make(
			yield* make("/v1/webhooks", {
				url: `https://hooks.example.com/${name}`,
				event_types: ["*"],
			}),
		)
		yield* Effect.orDie(
			(yield* WebhookDeliveryStore).enqueue(webhook, {
				delivery_id: WebhookDeliveryId.make(`whdel_${name}`),
				event_id: WebhookEventId.make(`whevt_${name}`),
				event_type: "session.status_idled",
				dedupe_key: name,
				payload_json: JSON.stringify({ workspace }),
			}),
		)
		return { name, workspace, key, client, endpoint, registered, webhook }
	})

const ways: ReadonlyArray<
	readonly [
		string,
		(
			call: Call,
			id: WorkspaceId,
			world: World,
		) => Effect.Effect<void, never, WorkspaceDeletionServices>,
		McpServer["answer"],
		/** How many vaults the workspace still has when its vendors are asked. */
		number,
	]
> = [
	[
		"in one go",
		(call, id) =>
			Effect.gen(function* () {
				expect((yield* call("DELETE", `/v1/workspaces/${id}`)).status).toBe(200)
			}),
		Effect.never,
		1,
	],
	[
		"when every page runs twice",
		(_call, id) =>
			Effect.gen(function* () {
				yield* (yield* TenantClient).directory.beginWorkspaceErasure(id, false)
				let page: WorkspaceDeletionStep | null = firstWorkspaceDeletionStep(id)
				while (page !== null) {
					yield* runWorkspaceDeletionStep(page)
					page = yield* runWorkspaceDeletionStep(page)
				}
			}),
		Effect.succeed({ removed: false }),
		1,
	],
	[
		"when a walk without these stores saved its last page",
		(_call, id) =>
			Effect.gen(function* () {
				yield* (yield* TenantClient).directory.beginWorkspaceErasure(id, false)
				let page: WorkspaceDeletionStep | null = {
					...firstWorkspaceDeletionStep(id),
					phase: "records",
					step: 7,
					walk: 3,
				}
				while (page !== null) {
					page = yield* runWorkspaceDeletionStep(page)
				}
			}),
		Effect.succeed({ removed: true }),
		1,
	],
	[
		"when v0.0.9 deleted it and the delete is sent again",
		(call, id, world) =>
			Effect.gen(function* () {
				const { directory, forTenant } = yield* TenantClient
				const tenant = forTenant(id)
				yield* directory.beginWorkspaceErasure(id, false)
				const vaults = yield* tenant.listVaults({
					workspace_id: id,
					include_archived: true,
					order: "asc",
				})
				for (const vault of vaults.data) {
					yield* tenant.deleteVault({ id: vault.id, workspace_id: id })
				}
				yield* directory.completeWorkspaceErasure(id)
				world.base.tenantClient
					.dbFor(DEFAULT_WORKSPACE_ID)
					.prepare("UPDATE workspaces SET admission_reason = 'late_payment' WHERE id = ?")
					.run(id)
				expect(yield* directory.getWorkspace(id)).toMatchObject({
					status: "erased",
					records_erased: false,
					admission_reason: "late_payment",
				})
				expect((yield* call("DELETE", `/v1/workspaces/${id}`)).status).toBe(200)
				expect(yield* directory.getWorkspace(id)).toMatchObject({ records_erased: true })
			}),
		Effect.succeed({ removed: true }),
		0,
	],
]

type Populated = Effect.Success<ReturnType<typeof populate>>

/** Every stored row of these workspaces, by store. */
const heldBy = (world: World, workspaces: ReadonlyArray<Populated>) =>
	Effect.gen(function* () {
		const deliveries = yield* WebhookDeliveryStore
		const { forTenant } = yield* TenantClient
		const queued = yield* Effect.forEach(workspaces, ({ webhook }) =>
			Effect.orDie(deliveries.listDeliveries(webhook, {})),
		)
		const subscriptions = yield* Effect.forEach(workspaces, ({ workspace }) =>
			forTenant(workspace).listMcpEventSubscriptions({ workspace_id: workspace }),
		)
		return {
			subscriptions: subscriptions.flat(),
			keys: world.keys.rows(),
			clients: world.clients.rows(),
			failures: world.clients.failures(),
			endpoints: [...(yield* world.endpoints.list())],
			queued: queued.flatMap(({ data }) => data),
		}
	})

const of = (
	all: Partial<Effect.Success<ReturnType<typeof heldBy>>>,
	{ name, ...rest }: Populated,
) =>
	Object.entries(all).flatMap(([store, rows]) =>
		rows
			.map((row: unknown) => JSON.stringify(row))
			.filter((row) => [name, ...Object.values(rest)].some((text) => row.includes(text)))
			.map((row) => `${store} ${row}`),
	)

const isMark = (row: string) => /^endpoints \["(?:revoked|subscription-cleanup):/u.test(row)

it.each(ways)(
	"erases what a deleted workspace kept in shared objects and nothing else, %s, whatever its vendors do",
	{ timeout: 120_000 },
	(_name, remove, answer, vaults) =>
		inWorld((call, world) =>
			Effect.gen(function* () {
				world.server.answer = answer
				const gone = yield* populate(call, world, "Gone")
				const kept = yield* populate(call, world, "Kept")
				const held = heldBy(world, [gone, kept])
				const before = yield* held
				const keptBefore = of(before, kept)
				expect(keptBefore).toHaveLength(1 + 27 + 1 + 1 + 2 + 1)
				expect(of(before, gone)).toHaveLength(keptBefore.length)

				const paused = { new_work: "paused", reason: "late_payment" }
				expect(
					(yield* call("POST", `/v1/workspaces/${gone.workspace}`, { admission: paused })).status,
				).toBe(200)
				yield* remove(call, gone.workspace, world)
				expect(yield* (yield* TenantClient).directory.getWorkspace(gone.workspace)).toMatchObject({
					status: "erased",
					name: "",
					admission_reason: "",
				})

				expect((yield* call("GET", `/v1/workspaces/${gone.workspace}`)).status).toBe(404)
				const after = yield* held
				expect(of(after, kept)).toEqual(keptBefore)
				// What stays refuses a late call of the vendor, or a late creation, at these ids.
				expect(new Map(after.endpoints.filter(([key]) => !key.startsWith("binding:")))).toEqual(
					new Map([
						[`revoked:${gone.endpoint}`, gone.workspace],
						[`revoked:${gone.registered}`, gone.workspace],
						[`subscription-cleanup:${gone.registered}`, "uncertain"],
					]),
				)
				expect(of(after, gone).filter((row) => !isMark(row))).toEqual([])
				expect(world.ended.toSorted((a, b) => a.id.localeCompare(b.id))).toEqual([
					{ id: "lease-of-Gone", vaults },
					{ id: "registration-of-Gone", vaults },
				])

				expect((yield* call("DELETE", `/v1/workspaces/${gone.workspace}`)).status).toBe(200)
				expect(yield* held).toEqual(after)
			}),
		),
)

it("erases the shared stores of a workspace whose deletion ended without them, each time its delete is sent", () =>
	inWorld((call, world) =>
		Effect.gen(function* () {
			const gone = yield* populate(call, world, "Gone")
			const kept = yield* populate(call, world, "Kept")
			const { directory, forTenant } = yield* TenantClient
			const { workspace } = gone
			const shared = Effect.map(
				heldBy(world, [gone, kept]),
				({ keys, clients, failures, endpoints }) => ({ keys, clients, failures, endpoints }),
			)
			const keptBefore = of(yield* shared, kept)
			yield* directory.beginWorkspaceErasure(workspace, false)
			yield* forTenant(workspace).eraseWorkspaceRecords(workspace)
			yield* directory.completeWorkspaceErasure(workspace, { recordsErased: true })
			expect(of(yield* shared, gone)).toHaveLength(27 + 1 + 1 + 2)

			const resend = call("DELETE", `/v1/workspaces/${workspace}`)
			expect((yield* resend).status).toBe(200)
			expect(of(yield* shared, gone).filter((row) => !isMark(row))).toEqual([])

			// A key whose creation was under way when the first walk passed.
			yield* world.keys.registry.createProviderCredential(
				ProviderCredentialId.make(`pcrd_${"0".repeat(32)}`),
				"openai",
				"Gone",
				{},
				"sk-late-key",
				null,
				null,
				workspace,
			)
			expect(of(yield* shared, gone).filter((row) => !isMark(row))).toHaveLength(1)
			expect((yield* resend).status).toBe(200)
			expect(of(yield* shared, gone).filter((row) => !isMark(row))).toEqual([])
			expect(of(yield* shared, kept)).toEqual(keptBefore)
			expect((yield* call("GET", `/v1/workspaces/${workspace}`)).status).toBe(404)
		}),
	))

it.each([
	[
		"provider",
		"/v1/provider_credentials",
		() => ({ provider: "openai", display_name: "Late", key: "sk-late-key" }),
	],
	[
		"client",
		"/v1/oauth_clients",
		() => ({ service: "github", client_id: "late", client_secret: "late-secret" }),
	],
	[
		"endpoint",
		"/v1/inbound_bindings",
		(automation_id: string) => ({ type: "webhook", automation_id }),
	],
	[
		"subscription",
		"/v1/inbound_bindings/mcp_events/subscriptions",
		(automation_id: string) => ({
			automation_id,
			mcp_server_url: EVENT_SERVER,
			credential: { vault_id: "vlt_late", credential_id: "vcrd_late" },
			event: "record.changed",
		}),
	],
] as const)(
	"keeps no %s that was being created while its workspace was deleted",
	{ timeout: 60_000 },
	(kind, path, payloadFor) =>
		inWorld((call, world) =>
			Effect.gen(function* () {
				const create = (name: string) =>
					Effect.gen(function* () {
						const made = yield* call("POST", "/v1/workspaces", { name })
						const workspace = WorkspaceId.make(idOf(made.body))
						const automation = yield* call(
							"POST",
							"/v1/automations",
							{ name: "Listen", start: "end", nodes: { end: { type: "end", result: "done" } } },
							workspace,
						)
						return { workspace, automation: idOf(automation.body) }
					})
				const gone = yield* create("Gone")
				const erasing = yield* create("Erasing")
				const kept = yield* create("Kept")
				const { directory, forTenant } = yield* TenantClient
				const during = ({ workspace, automation }: typeof gone, happens: Effect.Effect<unknown>) =>
					Effect.gen(function* () {
						const gate = makeGate()
						world.late[kind] = gate
						const creation = yield* Effect.forkChild(
							call("POST", path, payloadFor(automation), workspace),
						)
						yield* Effect.promise(() => gate.reached)
						yield* happens
						gate.release()
						return yield* Fiber.join(creation)
					})
				const rows = Effect.gen(function* () {
					const subscriptions = yield* Effect.forEach([gone, erasing, kept], ({ workspace }) =>
						forTenant(workspace).listMcpEventSubscriptions({ workspace_id: workspace }),
					)
					return [
						...world.keys.rows(),
						...world.clients.rows(),
						...[...(yield* world.endpoints.list())].filter(([key]) => key.startsWith("binding:")),
						...subscriptions.flat().map(({ id }) => id),
					]
				})

				expect(yield* during(kept, Effect.void)).toMatchObject({
					status: kind === "subscription" ? 202 : 201,
				})
				const before = yield* rows
				expect(before).toHaveLength(1)
				expect(
					yield* during(gone, call("DELETE", `/v1/workspaces/${gone.workspace}`)),
				).toMatchObject({
					status: 404,
					body: { error: { message: `Workspace ${gone.workspace} not found.` } },
				})
				expect(yield* rows).toEqual(before)
				expect(
					yield* during(
						erasing,
						Effect.andThen(
							directory.beginWorkspaceErasure(erasing.workspace, false),
							forTenant(erasing.workspace).beginRecordErasure(erasing.workspace),
						),
					),
				).toMatchObject({
					status: 409,
					body: { error: { message: `Workspace ${erasing.workspace} is being erased.` } },
				})
				expect(yield* rows).toEqual(before)
				expect(world.leased.filter((id) => id !== kept.workspace)).toEqual([])
			}),
		),
)
