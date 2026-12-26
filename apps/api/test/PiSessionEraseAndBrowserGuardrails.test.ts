import { makeTestObjectState } from "../../../packages/pi/test/helpers/DurableObjectState.ts"
import * as Cloudflare from "@alchemy.run/cloudflare"
import type * as PiMcpModule from "@checkfu/pi/mcp"
import type { PiHarnessSession } from "@checkfu/pi/pi"
import { createProviderModels } from "@checkfu/pi/provider-runtime"
import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context"
import type { TranscriptContext } from "@earendil-works/pi-ai"
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable"
import type {
	AgentChange,
	Harness,
	SignalResult,
	SignalToken,
	Storage,
	TaskId,
	ToolRegistration,
	UserInput,
} from "@earendil-works/pi-durable"
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare"
import { RuntimeContext } from "alchemy/RuntimeContext"
import { getWorkerExport } from "alchemy/Workers/Worker"
import { initializeAlarmCallbacks } from "alchemy/Workers/Workerd/AlarmCallback"
import type * as Context from "effect/Context"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Layer from "effect/Layer"
import * as Logger from "effect/Logger"
import type * as Schema from "effect/Schema"
import { beforeEach, describe, expect, it, vi } from "vitest"

const mockState = vi.hoisted(() => ({
	browserRunCalls: [] as Array<{ readonly binding: unknown; readonly options: unknown }>,
	browserCloseCalls: 0,
	browserCloseError: undefined as unknown,
	mcpDisposeCalls: 0,
	harnessDisposeCalls: 0,
}))

vi.mock("agents/browser", () => {
	class DurableBrowserSessionStore {
		readonly storage: unknown
		constructor(storage: unknown) {
			this.storage = storage
		}
	}
	const browserRun = (binding: unknown, options?: unknown) => {
		mockState.browserRunCalls.push({ binding, options })
		return { kind: "browser-run", binding, options }
	}
	class Browser {
		close() {
			mockState.browserCloseCalls += 1
			if (mockState.browserCloseError !== undefined) {
				const error = mockState.browserCloseError
				mockState.browserCloseError = undefined
				return Promise.reject(error)
			}
			return Promise.resolve(true)
		}
		liveView() {
			return Promise.resolve(undefined)
		}
	}
	return { Browser, DurableBrowserSessionStore, browserRun }
})

vi.mock("agents/browser/pi", () => ({
	browserTool: (): ToolRegistration => ({
		name: "browser",
		description: "Drive browser",
		parameters: { type: "object", properties: {} },
		callers: ["model"],
		replay: "unsafe",
		execute: async () => ({ output: [{ type: "text", text: "ok" }] }),
	}),
}))

vi.mock("agents/lifecycle", () => {
	class LifecycleCapability {
		readonly name: string
		lifecycle!: {
			readonly ctx: { readonly storage: unknown }
			readonly jobs: {
				readonly get: (id: string) => { readonly time: number } | undefined
				readonly push: (job: { readonly id: string; readonly time: number }) => Promise<void>
			}
		}
		constructor(name: string) {
			this.name = name
		}
	}
	class Lifecycle {
		readonly #host: { readonly ctx: unknown }
		readonly #jobs = new Map<string, { readonly id: string; readonly time: number }>()
		constructor(host: { readonly ctx: unknown }) {
			this.#host = host
		}
		use(capability: LifecycleCapability) {
			capability.lifecycle = {
				ctx: this.#host.ctx as { readonly storage: unknown },
				jobs: {
					get: (id) => this.#jobs.get(id),
					push: async (job) => {
						this.#jobs.set(job.id, job)
					},
				},
			}
			return this
		}
		async alarm() {
			return undefined
		}
	}
	return { Lifecycle, LifecycleCapability }
})

vi.mock("agents/harness/pi", () => {
	class PiHarness {
		readonly #factory: (args: {
			readonly storage: Storage
			readonly context: typeof BACKGROUND_CONTEXT
			readonly onWake: () => void
		}) => Promise<Harness>
		lifecycle!: {
			readonly ctx: { readonly storage: Parameters<typeof openDurableObjectSqliteStorage>[0] }
		}
		#opened: Promise<Harness> | undefined

		constructor(options: {
			readonly harness: (args: {
				readonly storage: Storage
				readonly context: typeof BACKGROUND_CONTEXT
				readonly onWake: () => void
			}) => Promise<Harness>
		}) {
			this.#factory = options.harness
		}

		async pi(): Promise<Harness> {
			if (this.#opened === undefined) {
				this.#opened = (async () => {
					const storage = await openDurableObjectSqliteStorage(this.lifecycle.ctx.storage, {
						prefix: "pi_",
					})
					const opened = await this.#factory({
						storage,
						context: BACKGROUND_CONTEXT,
						onWake: () => undefined,
					})
					opened.resume()
					return opened
				})()
			}
			return this.#opened
		}

		async root(options?: { readonly agent?: AgentChange }) {
			const pi = await this.pi()
			const existing = await pi.conversation(ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT)
			if (existing === undefined) {
				await pi.root(
					BACKGROUND_CONTEXT,
					options?.agent === undefined ? {} : { agent: options.agent },
				)
				return { created: true }
			}
			return { created: false }
		}

		async submit(
			input: UserInput,
			options?: {
				readonly operationId?: string
				readonly whenBusy?: "followUp" | "steer" | "reject"
				readonly onAbort?: "withdraw" | "keep"
			},
		) {
			const pi = await this.pi()
			const root = await pi.root(BACKGROUND_CONTEXT)
			await root.submit(
				{
					type: "input",
					content: input,
					whenBusy: options?.whenBusy ?? "followUp",
					onAbort: options?.onAbort ?? "keep",
					...(options?.operationId === undefined ? {} : { requestId: options.operationId }),
				},
				BACKGROUND_CONTEXT,
			)
		}

		async wait(operationId: string, options?: { readonly signal?: AbortSignal }) {
			const pi = await this.pi()
			const ctx =
				options?.signal === undefined
					? BACKGROUND_CONTEXT
					: withAbortSignal(options.signal, BACKGROUND_CONTEXT)
			const record = await pi.commit(
				(tx) => tx.submissionByRequest(ROOT_CONVERSATION_ID, operationId),
				ctx,
			)
			if (record === undefined) {
				return { status: "unanswered" as const, reason: "not_found" }
			}
			const submission = await pi.submission(record.id, ctx)
			if (submission === undefined) {
				return { status: "unanswered" as const, reason: "not_found" }
			}
			const settled = await submission.wait(ctx)
			return settled.status === "done"
				? { status: "done" as const }
				: { status: "unanswered" as const, reason: settled.reason }
		}

		async signal<T>(
			taskId: TaskId,
			token: SignalToken<T>,
			key: string,
			value: T,
		): Promise<SignalResult> {
			const pi = await this.pi()
			return pi.signal(taskId, token, key, value, BACKGROUND_CONTEXT)
		}

		async dispose(): Promise<void> {
			mockState.harnessDisposeCalls += 1
			const opened = this.#opened
			this.#opened = undefined
			if (opened !== undefined) {
				const pi = await opened.catch(() => undefined)
				await pi?.close(BACKGROUND_CONTEXT)
			}
		}
	}
	return { PiHarness }
})

vi.mock("@checkfu/pi/mcp", async (importOriginal) => {
	const actual = await importOriginal<typeof PiMcpModule>()
	return {
		...actual,
		makeSessionMcp: () => ({
			servers: () => [],
			publish: () => false,
			discover: async () => undefined,
			undiscovered: () => false,
			extensions: () => [],
			toolOf: () => undefined,
			mcpErrors: () => [],
			dispose: async () => {
				mockState.mcpDisposeCalls += 1
			},
		}),
	}
})

import { ApiWorker } from "../src/Api.ts"
import { ConnectionLive } from "../src/Connection/Connection.do.ts"
import { CustodyCipher, plaintextCustodyCipher } from "../src/Connection/CustodyCipher.ts"
import { makeApiHandler } from "../src/Http/Router.ts"
import { PiProviderRuntime, PiSession, PiSessionLive } from "../src/Pi/PiSession.do.ts"
import { Sandboxes } from "../src/Sandbox/Sandboxes.ts"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import { SessionWorkspaceLive } from "../src/Workspace/SessionWorkspace.do.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	makeScriptedPiModels,
	sendAndSettle,
	sendRequest,
} from "./helpers/ApiHarness.ts"

type ErasablePiSession = PiHarnessSession & {
	readonly eraseConversation: () => Effect.Effect<void>
}

interface TypedPiExport {
	readonly constructor: Effect.Effect<
		Effect.Effect<ErasablePiSession, never, Cloudflare.DurableObjectState | RuntimeContext>,
		never,
		Cloudflare.DurableObjectState
	>
	readonly services: Context.Context<never>
}

const fakeBrowserBinding = {
	fetch: async () => new Response("{}"),
}
const fakeLoaderBinding = {
	get: () => {
		throw new Error("unused loader")
	},
}

const fakeRpcStub = {
	enter: async () => true,
	runTool: async () => ({ content: [], isError: false }),
	saveToolResultFiles: async () => true,
	writeScriptOutput: async () => undefined,
	stopTask: async () => undefined,
	beginModelUsage: async () => ({ ok: true as const }),
	settleModelUsage: async () => ({ ok: true as const }),
	credentialAccess: async () => null,
	sessionAutomationMcp: async () => ({ status: 200, body: "{}" }),
	execute: async () => undefined,
	fetch: async () => new Response("ok"),
}

const dummyNs = {
	getByName: () => fakeRpcStub,
	newUniqueId: () => ({ toString: () => "id" }),
	idFromName: (name: string) => ({ name, toString: () => name }),
	idFromString: (id: string) => ({ toString: () => id }),
	get: () => fakeRpcStub,
	jurisdiction: () => dummyNs,
}

const sentContexts: Array<TranscriptContext> = []
const scriptedModels = makeScriptedPiModels(async (model, context) => {
	sentContexts.push(context)
	return makeAssistantReply(model, null, "ok", 4, 2)
})

const cipherLayer = Layer.succeed(CustodyCipher, plaintextCustodyCipher)
const TestPiSessionWorker = Cloudflare.Worker(
	"PiSessionEraseTestWorker",
	{ main: import.meta.url },
	Effect.gen(function* () {
		yield* PiSession
		return { fetch: Effect.succeed(HttpServerResponse.empty()) }
	}).pipe(
		Effect.provide(
			PiSessionLive.pipe(
				Layer.provide(
					Layer.mergeAll(
						Layer.succeed(PiProviderRuntime, {
							forSession: () =>
								Effect.succeed({
									createModels: () => scriptedModels,
									pricingFor: () => ({ type: "unknown", reason: "price_unavailable" }) as const,
									checkCredentials: () => ({ ok: true }) as const,
								}),
						}),
						SessionWorkspaceLive.pipe(
							Layer.provide(
								Layer.mergeAll(
									Layer.succeed(Sandboxes, {
										open: () => Effect.die(new Error("no sandbox")),
										remove: () => Effect.void,
									}),
									ConnectionLive.pipe(Layer.provide(cipherLayer)),
									cipherLayer,
								),
							),
						),
						ConnectionLive.pipe(Layer.provide(cipherLayer)),
					),
				),
			),
		),
	),
)

const piWorkerExport = getWorkerExport<TypedPiExport>(
	{
		entrypoint: TestPiSessionWorker,
		stack: { name: "test", stage: "test" },
		exportName: "PiSession",
	},
	{
		platform: Layer.mergeAll(SecureRandom.layerWebCrypto, Logger.layer([])),
		env: Effect.succeed({
			PiSession: dummyNs,
			SessionWorkspace: dummyNs,
			Connection: dummyNs,
			CodemodeSandbox: dummyNs,
			RepoLineageDO: dummyNs,
			SessionDO: dummyNs,
			[ApiWorker.LogicalId]: fakeRpcStub,
			ArtifactBucket: { get: () => Promise.resolve(null), put: () => Promise.resolve(null) },
			BROWSER: fakeBrowserBinding,
			BROWSER_LOADER: fakeLoaderBinding,
		}),
	},
)

const bootPiSession = async (sessionId: string) => {
	const { state, kvStore, deleteAlarmCalls, deleteAllCalls, close } = makeTestObjectState(sessionId)
	const built = await piWorkerExport.build(() => undefined)
	const rawState = {
		...state,
		id: { name: sessionId, toString: () => sessionId },
		exports: {},
	} as unknown as Parameters<typeof initializeAlarmCallbacks>[0]
	const closeCallbacks = initializeAlarmCallbacks(rawState)
	try {
		const doState = Cloudflare.fromDurableObjectState(rawState)
		const runWith = <A>(
			effect: Effect.Effect<A, never, Cloudflare.DurableObjectState | RuntimeContext>,
		) =>
			Effect.runPromise(
				effect.pipe(
					Effect.provideService(Cloudflare.DurableObjectState, doState),
					Effect.provideService(RuntimeContext, built.runtimeContext),
					Effect.provideContext(built.export.services),
					Effect.provideContext(built.context),
				),
			)
		const instance = await runWith(await runWith(built.export.constructor))
		return {
			instance,
			kvStore,
			deleteAlarmCalls,
			deleteAllCalls,
			close,
		}
	} finally {
		closeCallbacks()
	}
}

beforeEach(() => {
	mockState.browserRunCalls = []
	mockState.browserCloseCalls = 0
	mockState.browserCloseError = undefined
	mockState.mcpDisposeCalls = 0
	mockState.harnessDisposeCalls = 0
})

describe("PiSession.do.ts eraseConversation delegation", () => {
	it("closes the session browser, disposes harness and MCP, clears KV caches, and deletes storage even if browser.close() rejects", async () => {
		const host = await bootPiSession("sess_pi_do_erase")
		try {
			const turn = await Effect.runPromise(
				host.instance.runTurn({
					operationId: "turn:1",
					unpublishedOperationIds: [],
					turn: 1,
					provider: "openai",
					modelId: "gpt-4o-mini",
					system: null,
					text: "warm session resources",
					tools: JSON.stringify([{ type: "browser_toolset" }]),
					mcp: {
						servers: [
							{
								name: "docs",
								url: "https://mcp.example.com/rpc",
								vault_id: null,
								credential_id: null,
								catalog: false,
							},
						],
						networking: { type: "unrestricted" },
					},
					networking: { type: "unrestricted" },
				}),
			)
			expect(turn.ok).toBe(true)
			expect(host.kvStore.get("agent-tools")).toContain("browser_toolset")

			// Simulate browser.close() rejecting — eraseConversation must still wipe alarms, storage, MCP, and KV caches.
			mockState.browserCloseError = new Error("upstream browser close failure")
			await Effect.runPromise(host.instance.eraseConversation())

			expect(mockState.browserCloseCalls).toBe(1)
			expect(mockState.harnessDisposeCalls).toBe(1)
			expect(mockState.mcpDisposeCalls).toBe(1)
			expect(host.deleteAlarmCalls()).toBe(1)
			expect(host.deleteAllCalls()).toBe(1)
			expect(host.kvStore.size).toBe(0)

			// Verify in-memory agent-tools cache was invalidated so a fresh turn persists new tools.
			const freshTools = JSON.stringify([
				{
					type: "custom",
					name: "post_erase_tool",
					description: "After erase",
					input_schema: { type: "object", properties: {} },
				},
			])
			const afterErase = await Effect.runPromise(
				host.instance.runTurn({
					operationId: "turn:1",
					unpublishedOperationIds: [],
					turn: 1,
					provider: "openai",
					modelId: "gpt-4o-mini",
					system: null,
					text: "after erase",
					tools: freshTools,
					networking: { type: "unrestricted" },
				}),
			)
			expect(afterErase.ok).toBe(true)
			expect(host.kvStore.get("agent-tools")).toContain("post_erase_tool")
		} finally {
			host.close()
		}
	})
})

describe("Environment browser networking validation and SessionHarness plumbing", () => {
	it("rejects cloud browser on limited environments with no public allowed_hosts and plumbs limited networking to PiSession turns", async () => {
		const { layer, closeAll, requests } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					const tenants = yield* TenantClient
					const post = (path: string, body: Schema.JsonObject) =>
						sendRequest(fetch, { method: "POST", path, headers: AUTH_HEADERS, body })

					// 1. Empty allowed_hosts + cloud browser must be rejected on create.
					const emptyHostsEnv = yield* post("/v1/environments", {
						name: "Browser Empty Hosts",
						config: {
							type: "cloud",
							browser: { type: "cloud" },
							networking: {
								type: "limited",
								allow_mcp_servers: false,
								allow_package_managers: false,
								allowed_hosts: [],
							},
						},
					})
					expect(emptyHostsEnv.status).toBe(400)
					expect(JSON.stringify(yield* Effect.promise(() => emptyHostsEnv.json()))).toContain(
						"allowed_hosts",
					)

					// 2. Private/local-only allowed_hosts + cloud browser must also be rejected on create.
					const privateOnlyEnv = yield* post("/v1/environments", {
						name: "Browser Localhost Only",
						config: {
							type: "cloud",
							browser: { type: "cloud" },
							networking: {
								type: "limited",
								allow_mcp_servers: false,
								allow_package_managers: false,
								allowed_hosts: ["localhost", "127.0.0.1"],
							},
						},
					})
					expect(privateOnlyEnv.status).toBe(400)

					// 3. Limited environment with valid public allowed_hosts + cloud browser succeeds.
					const limitedNetworking = {
						type: "limited" as const,
						allow_mcp_servers: false,
						allow_package_managers: false,
						allowed_hosts: ["allowed.example"],
					}
					const allowedEnvRes = yield* post("/v1/environments", {
						name: "Browser Limited",
						config: {
							type: "cloud",
							browser: { type: "cloud" },
							networking: limitedNetworking,
						},
					})
					expect(allowedEnvRes.status).toBe(201)
					const allowedEnv = (yield* Effect.promise(() => allowedEnvRes.json())) as {
						readonly id: string
					}

					// 4. Updating that environment to empty allowed_hosts with cloud browser is rejected.
					const badUpdate = yield* post(`/v1/environments/${allowedEnv.id}`, {
						version: 1,
						config: {
							type: "cloud",
							browser: { type: "cloud" },
							networking: {
								type: "limited",
								allow_mcp_servers: false,
								allow_package_managers: false,
								allowed_hosts: [],
							},
						},
					})
					expect(badUpdate.status).toBe(400)

					// 5. Session with browser_toolset (no MCP servers) forwards environment networking on HarnessTurnRequest.
					const agentRes = yield* post("/v1/agents", {
						name: "Browser Agent",
						model: "gpt-4o-mini",
						tools: [{ type: "browser_toolset" }],
					})
					expect(agentRes.status).toBe(201)
					const agent = (yield* Effect.promise(() => agentRes.json())) as { readonly id: string }

					const sessionRes = yield* post("/v1/sessions", {
						agent: agent.id,
						environment_id: allowedEnv.id,
					})
					expect(sessionRes.status).toBe(201)
					const session = (yield* Effect.promise(() => sessionRes.json())) as {
						readonly id: string
					}

					yield* sendAndSettle(fetch, session.id, ["Open allowed.example"], 1)
					expect(requests).toHaveLength(1)
					expect(requests[0]?.networking).toEqual(limitedNetworking)
					const remote = yield* post("/v1/environments", {
						name: "Remote browser",
						config: {
							type: "self_hosted",
							browser: { type: "cdp", url: "wss://browser.example.com/session" },
						},
					})
					const remoteEnv = (yield* Effect.promise(() => remote.json())) as { readonly id: string }
					const remoteSession = yield* post("/v1/sessions", {
						agent: agent.id,
						environment_id: remoteEnv.id,
					})
					expect(remoteSession.status).toBe(201)
					const remoteId = (yield* Effect.promise(() => remoteSession.json())) as {
						readonly id: string
					}
					yield* sendAndSettle(fetch, remoteId.id, ["Open example.com"], 1)
					expect(requests[1]).toMatchObject({ browserProvider: "cdp" })

					// 6. SessionInputs also rejects pre-existing stored limited environments with empty allowed_hosts.
					yield* tenants.forTenant(DEFAULT_WORKSPACE_ID).createEnvironmentV2({
						id: "env_legacy_empty_browser",
						workspace_id: DEFAULT_WORKSPACE_ID,
						name: "Legacy Empty Browser",
						description: null,
						config_json: JSON.stringify({
							type: "cloud",
							browser: { type: "cloud" },
							networking: {
								type: "limited",
								allow_mcp_servers: false,
								allow_package_managers: false,
								allowed_hosts: [],
							},
						}),
						metadata_json: "{}",
					})
					const refusedSession = yield* post("/v1/sessions", {
						agent: agent.id,
						environment_id: "env_legacy_empty_browser",
					})
					expect(refusedSession.status).toBe(400)
					expect(JSON.stringify(yield* Effect.promise(() => refusedSession.json()))).toContain(
						"allowed_hosts",
					)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	}, 30_000)
})

describe("The request of an agent without a prompt", () => {
	const lookup = {
		type: "custom",
		name: "lookup_order",
		description: "Looks an order up",
		input_schema: { type: "object", properties: {} },
	}

	interface AgentSettings {
		readonly system?: string
		readonly replies_only?: boolean
		readonly tools?: ReadonlyArray<typeof lookup | { readonly type: "agent_toolset" }>
	}

	const provider = createProviderModels({
		env: { ANTHROPIC_API_KEY: "sk-ant-fixture", OPENAI_API_KEY: "sk-fixture" },
	})

	/** The body a provider would get. Nothing is sent. */
	const bodyFor = async (providerId: string, modelId: string, context: TranscriptContext) => {
		const model = provider.getModel(providerId, modelId)
		if (model === undefined) {
			throw new Error(`${providerId} has no ${modelId}.`)
		}
		const bodies: Array<string> = []
		await provider.completeSimple(model, context, {
			maxRetries: 0,
			fetch: async (input, init) => {
				bodies.push(await new Request(input, init).text())
				return Response.json({ error: { message: "Not sent" } }, { status: 400 })
			},
		})
		expect(bodies).toHaveLength(1)
		return JSON.parse(bodies[0] ?? "") as {
			readonly system?: ReadonlyArray<{ readonly text: string }>
			readonly input?: ReadonlyArray<{ readonly role: string; readonly content: unknown }>
		}
	}

	/** What the API hands to the session's object for the first message of a session of `agent`. */
	const requestOf = async (agent: AgentSettings, withEnvironment: boolean) => {
		const harness = makePiDurableTestLayer((model) =>
			Promise.resolve(makeAssistantReply(model, null, "ok", 4, 2)),
		)
		try {
			return await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					const create = (path: string, body: unknown) =>
						Effect.gen(function* () {
							const res = yield* sendRequest(fetch, {
								method: "POST",
								path,
								headers: AUTH_HEADERS,
								body,
							})
							expect(res.status).toBeLessThan(300)
							return (yield* Effect.promise(() => res.json())) as { readonly id: string }
						})
					const { id } = yield* create("/v1/agents", {
						name: "Promptless",
						model: "gpt-4o-mini",
						...agent,
					})
					const environment = withEnvironment
						? { environment_id: (yield* create("/v1/environments", { name: "Env" })).id }
						: {}
					const session = yield* create("/v1/sessions", { agent: id, ...environment })
					yield* create(`/v1/sessions/${session.id}/events`, {
						events: [
							{ type: "system.message", content: [{ type: "text", text: "Answer in French" }] },
						],
					})
					yield* sendAndSettle(fetch, session.id, ["Hello"], 1)
					const [request] = harness.requests
					if (request === undefined) {
						throw new Error("The session must have run a turn")
					}
					return request
				}).pipe(Effect.scoped, Effect.provide(harness.layer)),
			)
		} finally {
			await harness.closeAll()
		}
	}

	it.each([
		["no tools of its own", {}, false, 1],
		["a custom tool", { tools: [lookup] }, false, 1],
		["an environment", { tools: [{ type: "agent_toolset" }] }, true, 1],
		["replies only", { replies_only: true }, false, 0],
		["a prompt", { system: "Be brief." }, false, 1],
	] as const)(
		"leads with the session's text, unless a prompt does: %s",
		async (name, agent, withEnvironment, hasTools) => {
			const request = await requestOf(agent, withEnvironment)
			const object = await bootPiSession(`sess_leading_${name.replaceAll(" ", "_")}`)
			try {
				sentContexts.length = 0
				expect((await Effect.runPromise(object.instance.runTurn(request))).ok).toBe(true)
				expect(
					await Effect.runPromise(
						object.instance.changeContext({ _tag: "Reset", summary: "Start here." }),
					),
				).toBe("changed")
				const next = { ...request, operationId: "turn:2", turn: request.turn + 1 }
				expect((await Effect.runPromise(object.instance.runTurn(next))).ok).toBe(true)

				expect(sentContexts).toHaveLength(2)
				for (const context of sentContexts) {
					const [leading, ...later] = context.messages
					if (leading?.role !== "system") {
						throw new Error("The request must start with a system message")
					}
					expect((leading.toolsAdded ?? []).length > 0).toBe(hasTools === 1)
					const prompts = later.filter(({ role }) => role === "system")
					if ("system" in agent) {
						expect(JSON.stringify(leading.sections)).toContain("Be brief.")
						expect(JSON.stringify(leading)).not.toContain("Answer in French")
						expect(prompts).toHaveLength(1)
						expect(JSON.stringify(prompts)).toContain("Answer in French")
					} else {
						expect(leading.content).toBe(request.systemContext)
						expect(leading.content).toContain("Answer in French")
						expect(prompts).toHaveLength(0)
						const claude = await bodyFor("anthropic", "claude-opus-5-5", context)
						expect(claude.system?.map(({ text }) => text)).toEqual([request.systemContext])
						const gpt = await bodyFor("openai", "gpt-5.5", context)
						expect(gpt.input?.[0]).toEqual({ role: "developer", content: request.systemContext })
					}
				}
			} finally {
				object.close()
			}
		},
	)
})
