import { ConnectionLive } from "../src/Connection/Connection.do.ts"
import { CustodyCipherLive } from "../src/Connection/CustodyCipherLive.ts"
import * as Stream from "effect/Stream"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { SessionWorkspace } from "../src/Workspace/SessionWorkspace.do.ts"
import { join } from "node:path"
import * as Cloudflare from "@alchemy.run/cloudflare"
import { runPiSessionTurn } from "@checkfu/pi/pi"
import type { ProviderCredentialCheck } from "@checkfu/pi/providers"
import { createProviderModels } from "@checkfu/pi/provider-runtime"
import type { HarnessTurnRequest } from "@checkfu/pi/session-protocol"
import { describe, expect, it, vi } from "@effect/vitest"
import * as Alchemy from "alchemy"
import * as Alchemist from "alchemy/Alchemist"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { SessionHostWorker } from "../src/Harness/SessionHost.ts"
import {
	EnvPiProviderRuntimeLive,
	PiProviderRuntime,
	loadEnvPiProviderRuntime,
	staticPiProviderRuntime,
} from "../src/Pi/PiProviderRuntime.ts"
import type { PiSessionProviders } from "../src/Pi/PiProviderRuntime.ts"
import { PiSession, PiSessionLive, makePiHarnessBackend } from "../src/Pi/PiSession.do.ts"
import { ApiWorker } from "../src/Api.ts"

const makeTurnRequest = (turn: number, provider = "openai"): HarnessTurnRequest => ({
	operationId: `turn:${turn}`,
	unpublishedOperationIds: [],
	turn,
	provider,
	modelId: "gpt-4o-mini",
	system: null,
	text: "hello",
})

const planOnly = () => Effect.die(new Error("plan only"))

const PlannedWorkspace = SessionWorkspace.make(
	Effect.succeed(
		Effect.succeed({
			fetch: planOnly(),
			enter: planOnly,
			interrupt: planOnly,
			checkpoint: planOnly,
			verify: planOnly,
			writeFile: planOnly,
			restore: planOnly,
			runTool: planOnly,
			stopTask: planOnly,
			listOutputs: planOnly,
			readOutputs: planOnly,
			writeScriptOutput: planOnly,
			saveToolResultFiles: planOnly,
			prewarm: planOnly,
			sealTraceHeaders: planOnly,
			sendTrace: planOnly,
			serviceStatus: planOnly,
			environmentBuild: planOnly,
			prepare: planOnly,
			storeRepositoryToken: planOnly,
			configureStorage: planOnly,
			rewrapRepositoryTokens: planOnly,
			discard: planOnly,
		}),
	),
)

describe("PiProviderRuntime", () => {
	it.effect("resolves static provider credentials and models without reading environment", () =>
		Effect.gen(function* () {
			const runtime = staticPiProviderRuntime({
				env: { OPENAI_API_KEY: "sk-static-test" },
			})
			const providers = yield* runtime.forSession({ sessionId: "sess_static" })
			expect(providers.checkCredentials("openai")).toEqual({ ok: true })
			expect(providers.checkCredentials("anthropic")).toMatchObject({ ok: false })
			const models = providers.createModels()
			expect(models.getModel("openai", "gpt-4o-mini")?.id).toBe("gpt-4o-mini")
			const auth = yield* Effect.promise(() => models.getAuth("openai"))
			expect(auth?.auth.apiKey).toBe("sk-static-test")
		}),
	)

	it.effect(
		"preserves the receiver for class-based PiSessionProviders.checkCredentials and surfaces its message",
		() =>
			Effect.gen(function* () {
				class ScopedSessionProviders implements PiSessionProviders {
					readonly #allowedProvider: string
					constructor(allowedProvider: string) {
						this.#allowedProvider = allowedProvider
					}
					createModels() {
						return createProviderModels({ env: {} })
					}
					pricingFor() {
						return { type: "unknown", reason: "price_unavailable" } as const
					}
					checkCredentials(provider: string): ProviderCredentialCheck {
						if (provider === this.#allowedProvider) {
							return { ok: true }
						}
						return {
							ok: false,
							missing: ["OPENAI_API_KEY"],
							message: `Only "${this.#allowedProvider}" is enabled for this session.`,
						}
					}
				}

				const sessionProviders = new ScopedSessionProviders("anthropic")
				const backend = makePiHarnessBackend(
					{
						pi: async () => ({
							commit: async () => undefined,
						}),
					} as unknown as Parameters<typeof makePiHarnessBackend>[0],
					{
						isCancelled: () => false,
						markCancelled: () => undefined,
					} as unknown as Parameters<typeof makePiHarnessBackend>[1],
					{},
					() => undefined,
					() => Promise.resolve(true),
					sessionProviders,
				)

				expect(backend.hasApiKey("anthropic")).toBe(true)
				expect(backend.hasApiKey("openai")).toBe(false)
				const outcome = yield* runPiSessionTurn(makeTurnRequest(1, "openai"), backend)
				expect(outcome).toEqual({
					ok: false,
					error: {
						_tag: "TurnFailed",
						error_type: "missing_api_key_error",
						message: 'Only "anthropic" is enabled for this session.',
						terminal: false,
					},
				})
			}),
	)

	it.effect("loads provider credentials from environment via EnvPiProviderRuntimeLive", () =>
		Effect.gen(function* () {
			const runtime = yield* PiProviderRuntime
			const providers = yield* runtime.forSession({ sessionId: "sess_env" })
			expect(providers.checkCredentials("openai")).toEqual({ ok: true })
			expect(providers.checkCredentials("anthropic")).toMatchObject({ ok: false })
			const auth = yield* Effect.promise(() => providers.createModels().getAuth("openai"))
			expect(auth?.auth.apiKey).toBe("sk-from-env")
		}).pipe(
			Effect.provide(
				EnvPiProviderRuntimeLive.pipe(
					Layer.provide(
						ConfigProvider.layer(
							ConfigProvider.fromEnv({ env: { OPENAI_API_KEY: "sk-from-env" } }),
						),
					),
				),
			),
		),
	)

	it.effect("loadEnvPiProviderRuntime stays empty when no provider secrets are configured", () =>
		Effect.gen(function* () {
			const runtime = yield* loadEnvPiProviderRuntime()
			const providers = yield* runtime.forSession({ sessionId: "sess_empty" })
			expect(providers.checkCredentials("openai")).toMatchObject({ ok: false })
			expect(providers.checkCredentials("anthropic")).toMatchObject({ ok: false })
		}).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })))),
	)

	it.effect("supports overriding PiProviderRuntime with a custom Effect layer", () =>
		Effect.gen(function* () {
			const runtime = yield* PiProviderRuntime
			const providers = yield* runtime.forSession({ sessionId: "sess_custom_layer" })
			expect(providers.checkCredentials("anthropic")).toEqual({ ok: true })
			expect(providers.checkCredentials("openai")).toMatchObject({ ok: false })
		}).pipe(
			Effect.provide(
				Layer.succeed(
					PiProviderRuntime,
					staticPiProviderRuntime({ env: { ANTHROPIC_API_KEY: "sk-ant-injected" } }),
				),
			),
		),
	)

	it.live(
		"plans PiSessionLive with env secrets by default and skips env secrets when PiProviderRuntime is injected",
		() =>
			Effect.gen(function* () {
				const scratch = yield* Effect.acquireRelease(
					Effect.promise(() => mkdtemp(join(tmpdir(), "checkfu-pi-runtime-"))),
					(dir) => Effect.promise(() => rm(dir, { recursive: true, force: true })),
				)
				yield* Effect.acquireRelease(
					Effect.sync(() => {
						vi.stubEnv("ALCHEMY_HOME", join(scratch, "home"))
						vi.stubEnv("OPENAI_API_KEY", "sk-plan-env-test")
					}),
					() => Effect.sync(() => vi.unstubAllEnvs()),
				)

				const planWith = (stage: string, injectRuntime: boolean) => {
					const sessionLayer = injectRuntime
						? PiSessionLive.pipe(
								Layer.provide(
									Layer.succeed(PiProviderRuntime, staticPiProviderRuntime({ env: {} })),
								),
							)
						: PiSessionLive
					const providerLayer = Layer.provideMerge(sessionLayer, PlannedWorkspace)
					const worker = SessionHostWorker.make(
						{ main: import.meta.url },
						Effect.gen(function* () {
							yield* PiSession
							return SessionHostWorker.of({
								listProviderCredentials: () => Effect.succeed({ data: [], next_page: null }),
								getProviderCredential: () => Effect.succeed(null),
								createProviderCredential: () => Effect.succeed(null),
								updateProviderCredential: () => Effect.succeed({ status: "missing" }),
								listProviderModels: () => Effect.succeed([]),
								deleteProviderCredential: () => Effect.succeed(false),
								listOAuthClients: () => Effect.succeed({ data: [], next_page: null }),
								getOAuthClient: () => Effect.succeed(null),
								createOAuthClient: () => Effect.die(new Error("plan only")),
								updateOAuthClient: () => Effect.succeed({ status: "missing" as const }),
								deleteOAuthClient: () => Effect.succeed(false),
								oauthClientForService: () => Effect.succeed(null),
								beginConnectSignIn: () => Effect.succeed(false),
								takeConnectSignIn: () => Effect.succeed(null),
								dispatchJudgment: () => Effect.succeed({ status: 403, text: "" }),
								dispatchWorkflowModel: () => Effect.succeed({ status: 403, text: "" }),
								cloudflareDecisionAvailable: () => Effect.succeed(false),
								dispatchCloudflareDecision: () => Effect.succeed(null),
								watchPreviews: () => Stream.empty,
								recoverTurn: () => Effect.succeed(null),
								runTurn: () => Effect.die(new Error("plan only")),
								modelAcceptsImages: planOnly,
								steerTurn: () => Effect.succeed("idle" as const),
								abortTurn: () => Effect.succeed(false),
								eraseConversation: () => Effect.void,
								forkConversation: () => Effect.succeed(false),
								changeContext: () => Effect.succeed("no_context" as const),
								browserLiveView: () => Effect.succeed({ tabs: [], expires_in_ms: 0 }),
								sealTraceHeaders: planOnly,
								sendTrace: planOnly,
								serviceStatus: planOnly,
								environmentBuild: planOnly,
								prepareWorkspace: (_sessionId, _token, _repositories, config) =>
									Effect.succeed({
										ok: true,
										environment_config: config,
										machine_credentials: [],
									}),
								storeRepositoryToken: () => Effect.void,
								interruptWorkspace: () => Effect.void,
								checkpointWorkspace: () => Effect.void,
								verifyWorkspace: () =>
									Effect.succeed({
										status: "error" as const,
										exit_code: null,
										duration_ms: 0,
										output_excerpt: "",
									}),
								writeWorkspaceFile: () => Effect.undefined,
								restoreWorkspace: () => Effect.succeed({ status: "unknown_commit" }),
								listOutputs: () => Effect.succeed({ ok: true, files: [], skipped: [] }),
								readOutputs: () => Effect.succeed([]),
								discardWorkspace: () => Effect.void,
								putSecret: () => Effect.die(new Error("plan only")),
								putOAuthSecret: () => Effect.die(new Error("plan only")),
								oauthSummary: () => Effect.succeed(null),
								startMcpAuthorization: () => Effect.die(new Error("plan only")),
								stageMcpAuthorization: () => Effect.die(new Error("plan only")),
								confirmMcpAuthorization: () => Effect.die(new Error("plan only")),
								mcpAuthorizationStatus: () => Effect.die(new Error("plan only")),
								eraseSecret: () => Effect.void,
								sealVault: () => Effect.void,
								rewrapVaultSecrets: () => Effect.succeed({ updated: 0, skipped: 0, locked: 0 }),
								rewrapWorkspaceTokens: () => Effect.succeed({ updated: 0, skipped: 0, locked: 0 }),
								relayWorkspaceEgress: () => Effect.die("unused"),
								callerPublicKeys: () => Effect.succeed([]),
								callToolUrl: () => Effect.die("unused"),
								pauseUsage: () => Effect.die(new Error("plan only")),
								toolEvents: () => Effect.succeed([]),
								answerCall: () => Effect.succeed("gone" as const),
								customToolFaults: () => Effect.succeed([]),
								gradeJsonReply: () => Effect.die(new Error("Unexpected JSON reply grade")),
								importOpenApi: () => Effect.die(new Error("Unexpected OpenAPI import")),
								toolAuthorization: () => Effect.succeed(null),
								mcpList: () => Effect.die(new Error("Unexpected MCP discovery")),
								publicMcpList: () => Effect.die(new Error("Unexpected public MCP discovery")),
								mcpCall: () => Effect.die(new Error("Unexpected MCP call")),
								mcpCancel: () => Effect.void,
								apiCall: () => Effect.die(new Error("Unexpected OpenAPI call")),
								downloadChannelFile: planOnly,
								catalogPoll: () => Effect.die(new Error("Unexpected catalog poll")),
								readSkill: () => Effect.die(new Error("plan only")),
								leaseWork: () => Effect.die(new Error("plan only")),
								heartbeatWork: () => Effect.die(new Error("plan only")),
								leasedWork: () => Effect.die(new Error("plan only")),
								reportWork: () => Effect.die(new Error("plan only")),
							})
						}).pipe(
							Effect.provide(
								providerLayer.pipe(Layer.provide(ConnectionLive), Layer.provide(CustodyCipherLive)),
							),
						),
					)
					const stack = Alchemy.Stack(
						"PiProviderRuntimePlanTest",
						{
							providers: Cloudflare.providers(),
							state: Alchemy.localState(),
						},
						Effect.gen(function* () {
							yield* Cloudflare.Worker(ApiWorker.LogicalId, { main: import.meta.url })
							yield* SessionHostWorker
						}).pipe(Effect.provide(worker)),
					)
					return Alchemist.plan({
						stack,
						stage,
						operation: "deploy",
						dev: true,
					}).pipe(
						Effect.map(({ native }) => {
							const planned = native.resources["PiHarnessWorker"]
							expect(planned?.action).toBe("create")
							if (planned?.action !== "create") {
								return []
							}
							return Object.keys(planned.props.env ?? {})
						}),
						Effect.scoped,
						Effect.provide(Alchemist.layer()),
						Effect.provideService(Alchemy.AlchemyContext, {
							dotAlchemy: join(scratch, stage),
							dev: true,
							adopt: false,
						}),
					)
				}

				const defaultEnvKeys = yield* planWith("default-env", false)
				expect(defaultEnvKeys).toContain("OPENAI_API_KEY")

				const injectedEnvKeys = yield* planWith("injected-runtime", true)
				expect(injectedEnvKeys).not.toContain("OPENAI_API_KEY")
			}),
		60_000,
	)
})
