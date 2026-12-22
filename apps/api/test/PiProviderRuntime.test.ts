import { RepoWorker } from "../src/Repo/RepoWorkerDef.ts"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { makeSessionHost } from "../src/Harness/SessionHostWorker.ts"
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
import { makePiHarnessBackend } from "../src/Pi/PiSession.do.ts"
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

	it.effect(
		"plans a source entry with a deployment idle time, vault encryption and telemetry",
		() =>
			Effect.gen(function* () {
				const source = { provider: "session-host-fixture", devMode: "bundle" } as const
				const host = makeSessionHost({
					source,
					providers: "workspace-only",
					machineIdle: Effect.succeed("3 minutes" as const),
				})
				const props = yield* host.props
				expect(props).not.toHaveProperty("main")
				expect(props).toMatchObject({
					source,
					workersDev: false,
					dev: { port: 1339 },
					env: {
						CHECKFU_MACHINE_IDLE: "180000 millis",
						CHECKFU_TURN_TELEMETRY_URL: "http://127.0.0.1:8001",
					},
				})
				expect(props.env).toHaveProperty("CHECKFU_VAULT_ENCRYPTION_KEYS")
				expect(props.env).not.toHaveProperty("AI")
				expect(props.env).not.toHaveProperty("OPENAI_API_KEY")
			}).pipe(
				Effect.provide(
					ConfigProvider.layer(
						ConfigProvider.fromEnv({
							env: {
								OPENAI_API_KEY: "provider-key",
								CHECKFU_VAULT_ENCRYPTION_KEYS: "vault-key",
								CHECKFU_TURN_TELEMETRY_URL: "http://127.0.0.1:8001",
							},
						}),
					),
				),
			),
	)
	it.live(
		"plans SessionHost with env provider secrets only when the policy allows them",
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

				const planWith = (stage: string, providers: "environment" | "workspace-only") => {
					const host = makeSessionHost({ main: import.meta.url, providers })
					const worker = SessionHostWorker.make(host.props, host.implementation)
					const stack = Alchemy.Stack(
						"PiProviderRuntimePlanTest",
						{
							providers: Cloudflare.providers(),
							state: Alchemy.localState(),
						},
						Effect.gen(function* () {
							yield* Cloudflare.Worker(ApiWorker.LogicalId, { main: import.meta.url })
							yield* Cloudflare.Worker(RepoWorker.LogicalId, { main: import.meta.url })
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

				const defaultEnvKeys = yield* planWith("default-env", "environment")
				expect(defaultEnvKeys).toContain("OPENAI_API_KEY")

				const injectedEnvKeys = yield* planWith("injected-runtime", "workspace-only")
				expect(injectedEnvKeys).not.toContain("OPENAI_API_KEY")
			}),
		60_000,
	)
})
