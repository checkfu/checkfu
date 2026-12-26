import { DEFAULT_WORKSPACE_ID, WORKSPACE_HEADER, WorkspaceId } from "@checkfu/sdk/Schemas"
import { ARCHIVED, LISTED, makeListingStoreMemory } from "@checkfu/domain/Listing"
import { describe, expect, it } from "@effect/vitest"
import { RuntimeContext } from "alchemy/RuntimeContext"
import { ObjectHost, ObjectState } from "alchemy/Workers/ObjectHost"
import type { Stub } from "alchemy/Workers/ObjectHost"
import { storageCallbacks } from "alchemy/Workers/StorageCallbacks"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Ref from "effect/Ref"
import * as Schema from "effect/Schema"
import * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import { ProviderCredentialRegistry } from "../src/Connection/ProviderCredentialRegistry.ts"
import { makeApiHandler } from "../src/Http/Router.ts"
import { Inbound } from "../src/Incoming/Inbound.ts"
import { InboundObjectsLive } from "../src/Incoming/InboundObjects.ts"
import { InboundSecrets } from "../src/Incoming/InboundSecrets.ts"
import { makeMemoryObjectStorage } from "../src/MemoryObjectStorage.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"
import { makeProviderCredentialTestStore } from "./helpers/ProviderCredentialTestStore.ts"

const IdJson = Schema.Struct({ id: Schema.String })
const ListIdsJson = Schema.Struct({
	data: Schema.Array(Schema.Struct({ id: Schema.String })),
})
const decodeId = Schema.decodeUnknownSync(IdJson)
const decodeListIds = Schema.decodeUnknownSync(ListIdsJson)

const makeObjectHost = Effect.gen(function* () {
	const storage = makeMemoryObjectStorage()
	const alarm = yield* Ref.make<number | null>(null)
	const mutex = yield* Semaphore.make(1)
	const scope = yield* Scope.Scope
	const runtime = yield* RuntimeContext
	const callbacks = storageCallbacks(storage, {
		set: (at) => Ref.set(alarm, at),
		get: Ref.get(alarm),
	})
	const state = ObjectState.of({
		storage,
		exclusive: mutex.withPermits(1),
		waitUntil: (effect) => Effect.asVoid(Effect.forkDetach(effect)),
	})
	return Layer.succeed(ObjectHost, {
		declare: (_name, implementation) =>
			Effect.map(
				implementation.pipe(
					Effect.provide(callbacks.callbacks),
					Effect.provideService(ObjectState, state),
					Effect.provideService(RuntimeContext, runtime),
					Effect.provideService(Scope.Scope, scope),
				),
				(methods) => ({ getByName: () => methods as Stub }),
			),
	})
})

const makeWorld = () => {
	const { registry, close } = makeProviderCredentialTestStore()
	const base = makePiDurableTestLayer(async (model) =>
		makeAssistantReply(model, null, "unused", 1, 1),
	)
	const layer = base.layer.pipe(
		Layer.provideMerge(Layer.succeed(ProviderCredentialRegistry, registry)),
	)
	const run = async <A, E>(
		body: (api: {
			readonly call: (
				method: string,
				path: string,
				payload?: unknown,
				headers?: Readonly<Record<string, string>>,
			) => Effect.Effect<{ readonly status: number; readonly body: unknown }>
		}) => Effect.Effect<A, E>,
	): Promise<A> => {
		try {
			return await Effect.runPromise(
				Effect.gen(function* () {
					const hostLayer = yield* makeObjectHost
					const inboundContext = yield* Layer.build(
						InboundObjectsLive.pipe(
							Layer.provide([
								hostLayer,
								Layer.succeed(InboundSecrets, {
									seal: (id, value) => Effect.succeed(`${id}/${value}`),
									open: (id, sealed) => Effect.succeed(sealed.slice(id.length + 1)),
								}),
							]),
						),
					)
					const { fetch: apiFetch } = yield* makeApiHandler.pipe(
						Effect.provideService(Inbound, Context.get(inboundContext, Inbound)),
					)
					return yield* body({
						call: (method, path, payload, headers = AUTH_HEADERS) =>
							Effect.gen(function* () {
								const res = yield* sendRequest(apiFetch, {
									method,
									path,
									...(payload === undefined ? {} : { body: payload }),
									headers: { ...headers },
								})
								return { status: res.status, body: yield* Effect.promise(() => res.json()) }
							}),
					})
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			close()
			await base.closeAll()
		}
	}
	return { run }
}

describe("Cross-workspace isolation (Listing, Vaults, Webhooks, ProviderCredentials, InboundBindings)", () => {
	it("reports MCP event discovery as unavailable without the server-side custody adapter", async () => {
		await makeWorld().run(({ call }) =>
			Effect.gen(function* () {
				const reply = yield* call("POST", "/v1/inbound_bindings/mcp_events", {
					mcp_server_url: "https://mcp.example.com/mcp",
					credential: {
						vault_id: "vlt_0123456789abcdef01234567",
						credential_id: "vcrd_0123456789abcdef01234567",
					},
				})
				expect(reply.status).toBe(503)
			}),
		)
	})

	it(
		"creates independent Agents for the same idempotency key in two workspaces",
		{ timeout: 20_000 },
		async () => {
			await makeWorld().run(({ call }) =>
				Effect.gen(function* () {
					const alpha = yield* call("POST", "/v1/workspaces", { name: "Alpha" })
					const beta = yield* call("POST", "/v1/workspaces", { name: "Beta" })
					expect(alpha.status).toBe(201)
					expect(beta.status).toBe(201)
					const createIn = (workspace: string) =>
						call(
							"POST",
							"/v1/agents",
							{ name: "Shared name", model: "gpt-4o-mini" },
							{
								...AUTH_HEADERS,
								[WORKSPACE_HEADER]: workspace,
								"idempotency-key": "same-client-key",
							},
						)
					const left = yield* createIn(decodeId(alpha.body).id)
					const right = yield* createIn(decodeId(beta.body).id)
					expect(left.status).toBe(201)
					expect(right.status).toBe(201)
					expect(decodeId(left.body).id).not.toBe(decodeId(right.body).id)
					const leftReplay = yield* createIn(decodeId(alpha.body).id)
					const rightReplay = yield* createIn(decodeId(beta.body).id)
					expect(leftReplay).toEqual(left)
					expect(rightReplay).toEqual(right)
				}),
			)
		},
	)

	it("checks the rendered workspace scope of each resource in selected Preview", async () => {
		await makeWorld().run(({ call }) =>
			Effect.gen(function* () {
				const alpha = yield* call("POST", "/v1/workspaces", { name: "Alpha" })
				const beta = yield* call("POST", "/v1/workspaces", { name: "Beta" })
				expect(alpha.status).toBe(201)
				expect(beta.status).toBe(201)
				const headersA = { ...AUTH_HEADERS, [WORKSPACE_HEADER]: decodeId(alpha.body).id }
				const headersB = { ...AUTH_HEADERS, [WORKSPACE_HEADER]: decodeId(beta.body).id }
				const storeA = yield* call("POST", "/v1/memory_stores", { name: "Alpha notes" }, headersA)
				const storeB = yield* call("POST", "/v1/memory_stores", { name: "Beta notes" }, headersB)
				expect(storeA.status).toBe(201)
				expect(storeB.status).toBe(201)
				const own = decodeId(storeA.body).id
				const foreign = decodeId(storeB.body).id
				const unknown = own.slice(0, -1) + (own.endsWith("a") ? "b" : "a")
				const preview = (second: string) =>
					call(
						"POST",
						"/v1/automations/test",
						{
							start: "save",
							nodes: {
								save: {
									type: "each",
									items: "{{trigger.body.items}}",
									do: {
										type: "memory",
										action: "write",
										memory_store_id: "{{trigger.item.store}}",
										path: "/notes.md",
										content: "Preview contents",
										precondition: { type: "absent" },
									},
									then: { out: "done", error: null },
								},
								done: { type: "end" },
							},
							step: { node: "save" },
							trigger: { body: { items: [{ store: own }, { store: second }] } },
						},
						headersA,
					)
				expect(yield* preview(own)).toMatchObject({
					status: 200,
					body: { verdict: "waiting", error: null },
				})
				const unavailable = yield* preview(foreign)
				expect(unavailable).toMatchObject({
					status: 200,
					body: {
						verdict: "failed",
						error: {
							type: "workflow_resource_unavailable",
							message:
								"Item 2: The memory store of this step is not available in this workspace. It may be archived or deleted. Choose another one in the step.",
						},
					},
				})
				expect(yield* preview(unknown)).toEqual(unavailable)
				expect(
					yield* call("GET", `/v1/memory_stores/${own}/memories`, undefined, headersA),
				).toMatchObject({ status: 200, body: { data: [] } })
				expect(
					yield* call("GET", `/v1/memory_stores/${foreign}/memories`, undefined, headersB),
				).toMatchObject({ status: 200, body: { data: [] } })
			}),
		)
	})

	it("ListingStore isolates workspace_id and merges out-of-order updates commutatively", async () => {
		const store = makeListingStoreMemory()
		const wsAlpha = WorkspaceId.make("ws_alpha")
		const wsBeta = WorkspaceId.make("ws_beta")
		await Effect.runPromise(
			Effect.gen(function* () {
				yield* store.record([
					{ kind: "vault", id: "vlt_1", created_at: 20, agent_id: null, status: ARCHIVED },
					{
						kind: "vault",
						id: "vlt_1",
						workspace_id: wsAlpha,
						created_at: 10,
						resource_created_at: 10,
						agent_id: null,
						status: LISTED,
					},
					{
						kind: "vault",
						id: "vlt_2",
						workspace_id: wsBeta,
						created_at: 15,
						agent_id: null,
						status: LISTED,
					},
					{
						kind: "vault",
						id: "vlt_3",
						created_at: 12,
						agent_id: null,
						status: LISTED,
					},
				])
				const alphaPage = yield* store.page(
					{
						kind: "vault",
						workspace_id: wsAlpha,
						include_archived: true,
						agent_id: null,
						order: "asc",
					},
					{ take: 10, after: undefined },
				)
				expect(alphaPage.entries.map((e) => e.id)).toEqual(["vlt_1"])
				const betaPage = yield* store.page(
					{
						kind: "vault",
						workspace_id: wsBeta,
						include_archived: true,
						agent_id: null,
						order: "asc",
					},
					{ take: 10, after: undefined },
				)
				expect(betaPage.entries.map((e) => e.id)).toEqual(["vlt_2"])
				const defaultPage = yield* store.page(
					{
						kind: "vault",
						workspace_id: DEFAULT_WORKSPACE_ID,
						include_archived: true,
						agent_id: null,
						order: "asc",
					},
					{ take: 10, after: undefined },
				)
				expect(defaultPage.entries.map((e) => e.id)).toEqual(["vlt_3"])
				expect(yield* store.get("vault", "vlt_2", wsAlpha)).toBeNull()
				expect((yield* store.get("vault", "vlt_2", wsBeta))?.id).toBe("vlt_2")
			}),
		)
	})

	it("isolates Vaults, Credentials, Webhooks, ProviderCredentials, and InboundBindings across workspaces", async () => {
		const world = makeWorld()
		await world.run(({ call }) =>
			Effect.gen(function* () {
				const wsARes = yield* call("POST", "/v1/workspaces", { name: "Alpha" })
				expect(wsARes.status).toBe(201)
				const wsA = decodeId(wsARes.body).id

				const wsBRes = yield* call("POST", "/v1/workspaces", { name: "Beta" })
				expect(wsBRes.status).toBe(201)
				const wsB = decodeId(wsBRes.body).id

				const headersA = { ...AUTH_HEADERS, [WORKSPACE_HEADER]: wsA }
				const headersB = { ...AUTH_HEADERS, [WORKSPACE_HEADER]: wsB }

				const vaultARes = yield* call(
					"POST",
					"/v1/vaults",
					{ display_name: "Alpha Vault" },
					headersA,
				)
				expect(vaultARes.status).toBe(201)
				const vaultA = decodeId(vaultARes.body).id

				const vaultBRes = yield* call(
					"POST",
					"/v1/vaults",
					{ display_name: "Beta Vault" },
					headersB,
				)
				expect(vaultBRes.status).toBe(201)
				const vaultB = decodeId(vaultBRes.body).id

				const credARes = yield* call(
					"POST",
					`/v1/vaults/${vaultA}/credentials`,
					{
						display_name: "Alpha Key",
						auth: {
							type: "environment_variable",
							name: "ALPHA_TOKEN",
							allowed_hosts: ["api.alpha.example"],
							token: "secret-alpha-1234",
						},
					},
					headersA,
				)
				expect(credARes.status).toBe(201)
				const credA = decodeId(credARes.body).id

				expect(
					decodeListIds((yield* call("GET", "/v1/vaults", undefined, headersA)).body).data.map(
						(v) => v.id,
					),
				).toEqual([vaultA])
				expect(
					decodeListIds((yield* call("GET", "/v1/vaults", undefined, headersB)).body).data.map(
						(v) => v.id,
					),
				).toEqual([vaultB])
				expect(
					decodeListIds((yield* call("GET", "/v1/vaults", undefined, AUTH_HEADERS)).body).data,
				).toEqual([])

				expect((yield* call("GET", `/v1/vaults/${vaultA}`, undefined, headersB)).status).toBe(404)
				expect(
					(yield* call("POST", `/v1/vaults/${vaultA}`, { display_name: "Hijack" }, headersB))
						.status,
				).toBe(404)
				expect(
					(yield* call("POST", `/v1/vaults/${vaultA}/archive`, undefined, headersB)).status,
				).toBe(404)
				expect((yield* call("DELETE", `/v1/vaults/${vaultA}`, undefined, headersB)).status).toBe(
					404,
				)
				expect(
					(yield* call("GET", `/v1/vaults/${vaultA}/credentials`, undefined, headersB)).status,
				).toBe(404)
				expect(
					(yield* call("GET", `/v1/vaults/${vaultA}/credentials/${credA}`, undefined, headersB))
						.status,
				).toBe(404)
				expect(
					(yield* call(
						"POST",
						`/v1/vaults/${vaultA}/credentials/${credA}`,
						{ display_name: "Hijack" },
						headersB,
					)).status,
				).toBe(404)
				expect(
					(yield* call(
						"POST",
						`/v1/vaults/${vaultA}/credentials/${credA}/archive`,
						undefined,
						headersB,
					)).status,
				).toBe(404)
				expect(
					(yield* call("DELETE", `/v1/vaults/${vaultA}/credentials/${credA}`, undefined, headersB))
						.status,
				).toBe(404)

				const whARes = yield* call(
					"POST",
					"/v1/webhooks",
					{ url: "https://alpha.example.com/hook", event_types: ["vault.created"] },
					{ ...headersA, "idempotency-key": "shared-idem-key" },
				)
				expect(whARes.status).toBe(201)
				const whA = decodeId(whARes.body).id

				const whBRes = yield* call(
					"POST",
					"/v1/webhooks",
					{ url: "https://beta.example.com/hook", event_types: ["vault.created"] },
					{ ...headersB, "idempotency-key": "shared-idem-key" },
				)
				expect(whBRes.status).toBe(201)
				const whB = decodeId(whBRes.body).id
				expect(whA).not.toBe(whB)

				expect(
					decodeListIds((yield* call("GET", "/v1/webhooks", undefined, headersA)).body).data.map(
						(w) => w.id,
					),
				).toEqual([whA])
				expect(
					decodeListIds((yield* call("GET", "/v1/webhooks", undefined, headersB)).body).data.map(
						(w) => w.id,
					),
				).toEqual([whB])
				expect(
					decodeListIds((yield* call("GET", `/v1/webhooks?id=${whA}`, undefined, headersB)).body)
						.data,
				).toEqual([])
				expect((yield* call("GET", `/v1/webhooks/${whA}`, undefined, headersB)).status).toBe(404)
				expect(
					(yield* call("POST", `/v1/webhooks/${whA}`, { description: "Hijack" }, headersB)).status,
				).toBe(404)
				expect((yield* call("POST", `/v1/webhooks/${whA}/pause`, undefined, headersB)).status).toBe(
					404,
				)
				expect(
					(yield* call("POST", `/v1/webhooks/${whA}/resume`, undefined, headersB)).status,
				).toBe(404)
				expect(
					(yield* call("POST", `/v1/webhooks/${whA}/rotate_secret`, undefined, headersB)).status,
				).toBe(404)
				expect((yield* call("POST", `/v1/webhooks/${whA}/test`, undefined, headersB)).status).toBe(
					404,
				)
				expect((yield* call("DELETE", `/v1/webhooks/${whA}`, undefined, headersB)).status).toBe(404)
				expect(
					(yield* call("GET", `/v1/webhooks/${whA}/deliveries`, undefined, headersB)).status,
				).toBe(404)

				const pcrdARes = yield* call(
					"POST",
					"/v1/provider_credentials",
					{ provider: "openai", display_name: "Alpha OpenAI", key: "sk-alpha-secret-key" },
					{ ...headersA, "idempotency-key": "shared-pcrd-key" },
				)
				expect(pcrdARes.status).toBe(201)
				const pcrdA = decodeId(pcrdARes.body).id

				const pcrdBRes = yield* call(
					"POST",
					"/v1/provider_credentials",
					{ provider: "openai", display_name: "Beta OpenAI", key: "sk-beta-secret-key" },
					{ ...headersB, "idempotency-key": "shared-pcrd-key" },
				)
				expect(pcrdBRes.status).toBe(201)
				const pcrdB = decodeId(pcrdBRes.body).id
				expect(pcrdA).not.toBe(pcrdB)

				expect(
					decodeListIds(
						(yield* call("GET", "/v1/provider_credentials", undefined, headersA)).body,
					).data.map((c) => c.id),
				).toEqual([pcrdA])
				expect(
					decodeListIds(
						(yield* call("GET", "/v1/provider_credentials", undefined, headersB)).body,
					).data.map((c) => c.id),
				).toEqual([pcrdB])
				expect(
					(yield* call("GET", `/v1/provider_credentials/${pcrdA}`, undefined, headersB)).status,
				).toBe(404)
				expect(
					(yield* call(
						"POST",
						`/v1/provider_credentials/${pcrdA}`,
						{ display_name: "Hijack" },
						headersB,
					)).status,
				).toBe(404)
				expect(
					(yield* call("DELETE", `/v1/provider_credentials/${pcrdA}`, undefined, headersB)).status,
				).toBe(404)

				const createAutomationIn = (headers: Readonly<Record<string, string>>, label: string) =>
					Effect.gen(function* () {
						const agentRes = yield* call(
							"POST",
							"/v1/agents",
							{ name: `${label} Agent`, model: "gpt-4o-mini", system: "Helpful" },
							headers,
						)
						expect(agentRes.status).toBe(201)
						const envRes = yield* call(
							"POST",
							"/v1/environments",
							{ name: `${label} Env`, config: { type: "cloud" } },
							headers,
						)
						expect(envRes.status).toBe(201)
						const definition = {
							name: `${label} Inbound Automation`,
							agent: decodeId(agentRes.body).id,
							environment_id: decodeId(envRes.body).id,
							initial_events: [
								{ type: "user.message", content: [{ type: "text", text: "Handle event." }] },
							],
						}
						const autoRes = yield* call("POST", "/v1/automations", definition, headers)
						expect(autoRes.status).toBe(201)
						return { ...decodeId(autoRes.body), definition }
					})

				const { id: automationA, definition: definitionA } = yield* createAutomationIn(
					headersA,
					"Alpha",
				)
				const { id: automationB, definition: definitionB } = yield* createAutomationIn(
					headersB,
					"Beta",
				)
				const version = `/v1/automations/${automationA}/versions/1`
				const ownVersion = yield* call("GET", version, undefined, headersA)
				expect(ownVersion.status).toBe(200)
				expect(ownVersion.body).toMatchObject({ name: "Alpha Inbound Automation", revision: 1 })
				const foreignVersion = yield* call("GET", version, undefined, headersB)
				expect(foreignVersion.status).toBe(404)
				const credential = { vault_id: vaultA, credential_id: credA }
				const http = { type: "http", method: "GET", url: "https://api.alpha.example/", credential }
				const tool = {
					type: "tool",
					...credential,
					target: { type: "mcp", url: "https://api.alpha.example/mcp", name: "echo" },
					arguments: {},
				}
				const each = { type: "each", items: "{{trigger.body.items}}", do: tool }
				const script = {
					type: "code",
					script: "return await tools.lookup({});",
					tools: { lookup: { ...credential, target: tool.target } },
				}
				const graph = (action: typeof http | typeof tool | typeof each | typeof script) => ({
					start: "lookup",
					nodes: {
						lookup: { ...action, then: { out: "done", error: null } },
						done: { type: "end", result: "Finished" },
					},
				})
				const credentialProblem = (location: string) => ({
					status: 400,
					body: {
						error: {
							code: "automation_graph_unusable",
							message: `${location}: choose an available workspace vault credential.`,
						},
					},
				})
				for (const action of [http, tool, each, script]) {
					const attempted = yield* call(
						"POST",
						"/v1/automations",
						{ ...definitionB, ...graph(action) },
						headersB,
					)
					expect(attempted).toMatchObject(
						credentialProblem(action === script ? "lookup.lookup" : "lookup"),
					)
				}
				const polling = { url: "https://api.alpha.example/poll", every_seconds: 300, credential }
				expect(
					yield* call("POST", "/v1/automations", { ...definitionB, polling }, headersB),
				).toMatchObject(credentialProblem("Polling trigger"))
				expect(
					yield* call("POST", `/v1/automations/${automationB}`, graph(tool), headersB),
				).toMatchObject(credentialProblem("lookup"))
				expect(
					yield* call("POST", `/v1/automations/${automationB}`, { polling }, headersB),
				).toMatchObject(credentialProblem("Polling trigger"))
				const draftA = `/v1/automations/${automationA}/draft`
				const draftB = `/v1/automations/${automationB}/draft`
				for (const [method, path, payload] of [
					["GET", draftA, undefined],
					["PUT", draftA, { revision: 0, base_revision: 1, definition: definitionB }],
					["POST", `${draftA}/discard`, { revision: 0 }],
					["POST", `${draftA}/publish`, { revision: 0 }],
					["POST", `${draftA}/restore`, { revision: 0, base_revision: 2, source_revision: 1 }],
				] as const) {
					expect((yield* call(method, path, payload, headersB)).status).toBe(404)
				}
				expect(
					yield* call(
						"PUT",
						draftB,
						{ revision: 0, base_revision: 1, definition: { ...definitionB, ...graph(tool) } },
						headersB,
					),
				).toMatchObject(credentialProblem("lookup"))
				expect(yield* call("GET", draftB, undefined, headersB)).toMatchObject({
					status: 200,
					body: { revision: 0, draft: { status: "empty" } },
				})
				expect(
					yield* call(
						"POST",
						"/v1/automations/test",
						{ ...graph(http), trigger: { body: {} } },
						headersB,
					),
				).toMatchObject(credentialProblem("lookup"))
				expect(
					yield* call("POST", "/v1/automations/test_tools", graph(tool), headersB),
				).toMatchObject(credentialProblem("lookup"))
				expect(
					yield* call(
						"POST",
						"/v1/automations",
						{ ...definitionA, ...graph(http), polling },
						headersA,
					),
				).toMatchObject({ status: 201 })
				expect(
					yield* call(
						"POST",
						"/v1/automations/test",
						{ ...graph(http), trigger: { body: {} } },
						headersA,
					),
				).toMatchObject({ status: 200, body: { verdict: "waiting" } })

				// Cross-workspace inbound binding to another workspace's automation is refused.
				expect(
					(yield* call(
						"POST",
						"/v1/inbound_bindings",
						{ type: "webhook", automation_id: automationA },
						headersB,
					)).status,
				).toBe(404)

				const inbARes = yield* call(
					"POST",
					"/v1/inbound_bindings",
					{ type: "webhook", automation_id: automationA },
					headersA,
				)
				expect(inbARes.status).toBe(201)
				const inbA = decodeId(inbARes.body).id

				const inbBRes = yield* call(
					"POST",
					"/v1/inbound_bindings",
					{ type: "webhook", automation_id: automationB },
					headersB,
				)
				expect(inbBRes.status).toBe(201)
				const inbB = decodeId(inbBRes.body).id

				expect(
					decodeListIds(
						(yield* call("GET", "/v1/inbound_bindings", undefined, headersA)).body,
					).data.map((b) => b.id),
				).toEqual([inbA])
				expect(
					decodeListIds(
						(yield* call("GET", "/v1/inbound_bindings", undefined, headersB)).body,
					).data.map((b) => b.id),
				).toEqual([inbB])
				expect(
					(yield* call("GET", `/v1/inbound_bindings/${inbA}`, undefined, headersB)).status,
				).toBe(404)
				expect(
					(yield* call(
						"POST",
						`/v1/inbound_bindings/${inbA}`,
						{ metadata: { pwn: "yes" } },
						headersB,
					)).status,
				).toBe(404)
				expect(
					(yield* call("DELETE", `/v1/inbound_bindings/${inbA}`, undefined, headersB)).status,
				).toBe(404)
				expect(
					(yield* call("DELETE", `/v1/inbound_bindings/${inbA}`, undefined, headersA)).status,
				).toBe(200)
				expect(
					(yield* call("DELETE", `/v1/inbound_bindings/${inbA}`, undefined, headersB)).status,
				).toBe(404)
			}),
		)
	})
})
