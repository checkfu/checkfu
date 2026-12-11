import { AgentView } from "@checkfu/domain/Agent"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, vi } from "@effect/vitest"
import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Alchemy from "alchemy"
import * as Alchemist from "alchemy/Alchemist"
import { State } from "alchemy/State"
import * as Cause from "effect/Cause"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as FileSystem from "effect/FileSystem"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as Layer from "effect/Layer"
import * as Path from "effect/Path"
import * as Schema from "effect/Schema"
import type * as Scope from "effect/Scope"
import stack, {
	CLOUDFLARE_STATE_OBSERVABILITY,
	checkfuStack,
	forRetainedStage,
	publishDomainOnlyWhenRouted,
} from "../../../alchemy.run.ts"
import ApiWorker, { API_WORKER_PROPS } from "../src/ApiWorker.ts"
import { SESSION_HOST_WORKER_PROPS } from "../src/Harness/SessionHostWorker.ts"
import { ARTIFACT_BUCKET_PROPS, artifactBucketProps } from "../src/Artifacts/ArtifactStore.ts"
import { CONTENT_WORKER_PROPS } from "../src/Content/ContentWorker.ts"
import {
	API_DOMAIN_ENV,
	DETACH_ALL,
	MCP_DOMAIN_ENV,
	PUBLISH_DOMAIN_ENV,
	publishDomain,
} from "../src/CustomDomain.ts"
import { JURISDICTION_ENV } from "../src/Placement.ts"
import { sandboxMachineProps } from "../src/Sandbox/CloudflareSandboxes.do.ts"
import { keepDurableObjects } from "../src/Protection.ts"

const RemovalPolicyName = Schema.Literals(["retain", "destroy", "protect"])

const UNENFORCEABLE = "R2 cannot keep artifact files in that jurisdiction"

const bucketPropsFor = (env: Record<string, string>) =>
	artifactBucketProps.parse(ConfigProvider.fromUnknown(env, { preserveEmptyStrings: true }))

describe("Alchemy stack and worker entry", () => {
	it.effect(
		"loads ApiWorker and alchemy.run.ts without workerd, uses local state in dev, and bumps AgentView only with its shape",
		() =>
			Effect.gen(function* () {
				expect(ApiWorker).toBeDefined()
				expect(API_WORKER_PROPS.compatibility.date >= "2026-11-17").toBe(true)
				expect(ARTIFACT_BUCKET_PROPS).toEqual({ forceDestroy: true })
				expect(API_WORKER_PROPS.compatibility.flags).toEqual(["global_fetch_strictly_public"])
				expect(API_WORKER_PROPS.codeUpdateStrategy).toEqual({
					mode: "deferred",
					maxDelay: "12 minutes",
				})
				expect(API_WORKER_PROPS.observability).toEqual({
					enabled: true,
					issues: { enabled: true },
					logs: { enabled: true, invocationLogs: false },
				})
				expect(SESSION_HOST_WORKER_PROPS.compatibility.date >= "2026-11-17").toBe(true)
				expect(SESSION_HOST_WORKER_PROPS.compatibility.flags).toEqual([
					"global_fetch_strictly_public",
				])
				expect(SESSION_HOST_WORKER_PROPS.codeUpdateStrategy).toEqual({
					mode: "deferred",
					maxDelay: "12 minutes",
				})
				expect(SESSION_HOST_WORKER_PROPS.workersDev).toBe(false)
				expect(SESSION_HOST_WORKER_PROPS.observability).toEqual({
					enabled: true,
					logs: { enabled: true, invocationLogs: false },
					issues: { enabled: true },
				})
				expect(CONTENT_WORKER_PROPS.compatibility.date).toBe(API_WORKER_PROPS.compatibility.date)
				expect(CONTENT_WORKER_PROPS.observability).toEqual({
					enabled: true,
					logs: { enabled: true, invocationLogs: false },
					issues: { enabled: true },
				})
				expect(CLOUDFLARE_STATE_OBSERVABILITY).toEqual({
					enabled: true,
					logs: { enabled: true, invocationLogs: false },
				})
				expect(stack).toBeDefined()
				expect(AgentView.definition.version).toBe(19)

				const devStateLayer = stack.state.pipe(
					Layer.provide(
						Layer.mergeAll(
							Layer.succeedContext(
								Context.makeUnsafe<
									Exclude<
										Alchemy.StackServices,
										Alchemy.AlchemyContext | Alchemy.Stage | FileSystem.FileSystem | Path.Path
									>
								>(new Map()),
							),
							Layer.succeed(Alchemy.AlchemyContext, {
								dotAlchemy: "/nonexistent/.alchemy",
								dev: true,
								adopt: false,
							}),
							Layer.succeed(Alchemy.Stage, "dev"),
							FileSystem.layerNoop({
								makeDirectory: () => Effect.void,
								exists: () => Effect.succeed(false),
								readDirectory: () => Effect.succeed([]),
								writeFile: () => Effect.void,
								writeFileString: () => Effect.void,
								rename: () => Effect.void,
							}),
							Path.layer,
						),
					),
				)
				const devStateStore = yield* Effect.gen(function* () {
					const state = yield* State
					return yield* state
				}).pipe(Effect.provide(devStateLayer))
				expect(devStateStore.id).toBe("local")
			}),
	)

	it.effect(
		"requires an image for a managed sandbox and builds locally in source mode unless one is published",
		() =>
			Effect.gen(function* () {
				const props = (env: Record<string, string>) =>
					sandboxMachineProps.pipe(
						Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env })),
					)
				expect(yield* props({})).toEqual({
					schedulingPolicy: "durable_object",
					context: expect.any(String),
					dockerfile: "container/Sandbox.Dockerfile",
				})
				expect(
					yield* props({ CHECKFU_SANDBOX_IMAGE: "registry.example/sandbox:published" }),
				).toEqual({
					schedulingPolicy: "durable_object",
					image: "registry.example/sandbox:published",
				})
				const managed = { CHECKFU_MANAGED_DEPLOYMENT: "1" }
				expect(String(yield* Effect.flip(props(managed)))).toContain("CHECKFU_SANDBOX_IMAGE")
				expect(
					String(yield* Effect.flip(props({ ...managed, CHECKFU_SANDBOX_IMAGE: "" }))),
				).toContain("CHECKFU_SANDBOX_IMAGE")
				expect(
					yield* props({ ...managed, CHECKFU_SANDBOX_IMAGE: "registry.example/sandbox:revision" }),
				).toEqual({
					schedulingPolicy: "durable_object",
					image: "registry.example/sandbox:revision",
				})
			}),
	)

	it.effect("keeps artifact bytes in the R2 jurisdiction the objects are placed in", () =>
		Effect.gen(function* () {
			expect(yield* bucketPropsFor({})).toEqual({ forceDestroy: true })
			expect(yield* bucketPropsFor({ [JURISDICTION_ENV]: "" })).toEqual({ forceDestroy: true })
			for (const jurisdiction of ["eu", "fedramp", "us"]) {
				expect(yield* bucketPropsFor({ [JURISDICTION_ENV]: jurisdiction })).toEqual({
					forceDestroy: true,
					jurisdiction,
				})
			}
			const refused = yield* Effect.flip(bucketPropsFor({ [JURISDICTION_ENV]: "fedramp-high" }))
			expect(refused.message).toContain(UNENFORCEABLE)
		}),
	)

	it.live("refuses to plan a jurisdiction R2 cannot enforce before any network call", () =>
		Effect.gen(function* () {
			let requests = 0
			const scratch = yield* Effect.acquireRelease(
				Effect.promise(() => mkdtemp(join(tmpdir(), "checkfu-stack-"))),
				(dir) => Effect.promise(() => rm(dir, { recursive: true, force: true })),
			)
			yield* Effect.acquireRelease(
				Effect.sync(() => vi.stubEnv("ALCHEMY_HOME", join(scratch, "home"))),
				() => Effect.sync(() => vi.unstubAllEnvs()),
			)
			const planned = (jurisdiction: string) =>
				Effect.sync(() => vi.stubEnv(JURISDICTION_ENV, jurisdiction)).pipe(
					Effect.andThen(
						Alchemist.plan({
							stack: checkfuStack(Effect.void),
							stage: "jurisdiction",
							operation: "deploy",
						}),
					),
					Effect.scoped,
					Effect.provide(Alchemist.layer()),
					Effect.provideService(Alchemy.AlchemyContext, {
						dotAlchemy: join(scratch, "project"),
						dev: false,
						adopt: false,
					}),
					Effect.provideService(FetchHttpClient.Fetch, () => {
						requests += 1
						return Promise.reject(new Error("no network in this test"))
					}),
					Effect.exit,
					Effect.map((exit) => (Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "planned")),
				)
			expect(yield* planned("fedramp-high")).toContain(UNENFORCEABLE)
			expect(requests).toBe(0)
			expect(yield* planned("eu")).not.toContain(UNENFORCEABLE)
		}),
	)

	it.live(
		"refuses to replace or delete the artifact bucket on the production stage only",
		() =>
			Effect.gen(function* () {
				const scratch = yield* Effect.acquireRelease(
					Effect.promise(() => mkdtemp(join(tmpdir(), "checkfu-stack-"))),
					(dir) => Effect.promise(() => rm(dir, { recursive: true, force: true })),
				)
				yield* Effect.acquireRelease(
					Effect.sync(() => vi.stubEnv("ALCHEMY_HOME", join(scratch, "home"))),
					() => Effect.sync(() => vi.unstubAllEnvs()),
				)
				const bucketPolicy = (stage: string) =>
					Alchemist.plan({
						stack: checkfuStack(Effect.void),
						stage,
						operation: "deploy",
						dev: true,
					}).pipe(
						Effect.flatMap((plan) =>
							Schema.decodeUnknownEffect(RemovalPolicyName)(
								plan.native.resources["ArtifactBucket"]?.resource.RemovalPolicy,
							),
						),
						Effect.scoped,
						Effect.provide(Alchemist.layer()),
						Effect.provideService(Alchemy.AlchemyContext, {
							dotAlchemy: join(scratch, stage),
							dev: true,
							adopt: false,
						}),
					)
				expect(yield* bucketPolicy("production")).toBe("protect")
				expect(yield* bucketPolicy("staging")).toBe("destroy")
			}),
		60_000,
	)

	it.live(
		"gives no Worker the publish domain in dev, where nothing routes it, and refuses API settings that could sit inside it",
		() =>
			Effect.gen(function* () {
				const scratch = yield* Effect.acquireRelease(
					Effect.promise(() => mkdtemp(join(tmpdir(), "checkfu-stack-"))),
					(dir) => Effect.promise(() => rm(dir, { recursive: true, force: true })),
				)
				yield* Effect.acquireRelease(
					Effect.sync(() => vi.stubEnv("ALCHEMY_HOME", join(scratch, "home"))),
					() => Effect.sync(() => vi.unstubAllEnvs()),
				)
				const planned = (stage: string, env: Record<string, string>) =>
					Effect.sync(() => {
						for (const [name, value] of Object.entries(env)) {
							vi.stubEnv(name, value)
						}
					}).pipe(
						Effect.andThen(
							Alchemist.plan({
								stack: checkfuStack(Effect.void),
								stage,
								operation: "deploy",
								dev: true,
							}),
						),
						Effect.map(({ native }) => {
							const content = native.resources["ContentWorker"]
							const api = native.resources["ApiWorker"]
							return {
								routes: content?.action === "create" ? content.props.routes : content?.action,
								record: native.resources["PublishWildcard"] !== undefined,
								told: [content, api].map((worker) =>
									worker?.action === "create"
										? Object.keys(worker.props.env ?? {}).includes(PUBLISH_DOMAIN_ENV)
										: worker?.action,
								),
							}
						}),
						Effect.scoped,
						Effect.provide(Alchemist.layer()),
						Effect.provideService(Alchemy.AlchemyContext, {
							dotAlchemy: join(scratch, stage),
							dev: true,
							adopt: false,
						}),
						Effect.exit,
						Effect.map((exit) => (Exit.isFailure(exit) ? Cause.pretty(exit.cause) : exit.value)),
					)
				const none = { routes: undefined, record: false, told: [false, false] }
				expect(yield* planned("unset", {})).toEqual(none)
				expect(
					yield* planned("set", {
						[PUBLISH_DOMAIN_ENV]: "pages.example",
						[API_DOMAIN_ENV]: DETACH_ALL,
						[MCP_DOMAIN_ENV]: DETACH_ALL,
					}),
				).toEqual(none)
				expect(
					yield* planned("inside", {
						[PUBLISH_DOMAIN_ENV]: "pages.example",
						[API_DOMAIN_ENV]: "api.pages.example",
						[MCP_DOMAIN_ENV]: DETACH_ALL,
					}),
				).toContain(`${API_DOMAIN_ENV} is inside ${PUBLISH_DOMAIN_ENV} pages.example`)
				expect(
					yield* planned("implicit", {
						[PUBLISH_DOMAIN_ENV]: "pages.example",
						[API_DOMAIN_ENV]: "",
						[MCP_DOMAIN_ENV]: "",
					}),
				).toContain(
					`${API_DOMAIN_ENV} must be a hostname outside ${PUBLISH_DOMAIN_ENV} pages.example, or none`,
				)
			}),
		60_000,
	)

	it.effect("passes the publish domain to the Workers only outside dev", () =>
		Effect.gen(function* () {
			const seen = (dev: boolean) =>
				publishDomainOnlyWhenRouted(publishDomain).pipe(
					Effect.provideService(Alchemy.AlchemyContext, {
						dotAlchemy: "/nonexistent/.alchemy",
						dev,
						adopt: false,
					}),
					Effect.provideService(
						ConfigProvider.ConfigProvider,
						ConfigProvider.fromUnknown({ [PUBLISH_DOMAIN_ENV]: "Pages.example" }),
					),
				)
			expect(yield* seen(false)).toBe("pages.example")
			expect(yield* seen(true)).toBeUndefined()
		}),
	)

	it.effect("checks the shipped baseline in live, production and managed stages", () =>
		Effect.gen(function* () {
			const checked = (dev: boolean, stage: string, managed = false) => {
				let ran = false
				return forRetainedStage(
					Effect.sync(() => {
						ran = true
					}),
				).pipe(
					Effect.provideService(
						ConfigProvider.ConfigProvider,
						ConfigProvider.fromUnknown({ CHECKFU_MANAGED_DEPLOYMENT: managed }),
					),
					Effect.provide([
						Layer.succeed(Alchemy.AlchemyContext, {
							dotAlchemy: "/nonexistent/.alchemy",
							dev,
							adopt: false,
						}),
						Layer.succeed(Alchemy.Stage, stage),
					]),
					Effect.map(() => ran),
				)
			}
			expect(yield* checked(false, "production")).toBe(true)
			expect(yield* checked(false, "live")).toBe(true)
			expect(yield* checked(false, "staging", true)).toBe(true)
			expect(yield* checked(true, "production")).toBe(false)
			expect(yield* checked(true, "staging", true)).toBe(false)
			expect(yield* checked(false, "staging")).toBe(false)
		}),
	)

	it.live("refuses every way of addressing production before any network call", () =>
		Effect.gen(function* () {
			let requests = 0
			const scratch = yield* Effect.acquireRelease(
				Effect.promise(() => mkdtemp(join(tmpdir(), "checkfu-stack-"))),
				(dir) => Effect.promise(() => rm(dir, { recursive: true, force: true })),
			)
			yield* Effect.acquireRelease(
				Effect.sync(() => vi.stubEnv("ALCHEMY_HOME", join(scratch, "home"))),
				() => Effect.sync(() => vi.unstubAllEnvs()),
			)
			const stack = checkfuStack(Effect.die(new Error("baseline refused")))
			const refused = <A, E>(operation: Effect.Effect<A, E, Alchemist.Services | Scope.Scope>) =>
				operation.pipe(
					Effect.scoped,
					Effect.provide(Alchemist.layer()),
					Effect.provideService(Alchemy.AlchemyContext, {
						dotAlchemy: join(scratch, "project"),
						dev: false,
						adopt: false,
					}),
					Effect.provideService(FetchHttpClient.Fetch, () => {
						requests += 1
						return Promise.reject(new Error("no network in this test"))
					}),
					Effect.exit,
					Effect.map((exit) => (Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "not refused")),
				)
			const production = { stack, stage: "production" }
			expect(yield* refused(Alchemist.plan({ ...production, operation: "deploy" }))).toContain(
				"baseline refused",
			)
			expect(yield* refused(Alchemist.Drift.scan(production))).toContain("baseline refused")
			expect(yield* refused(Alchemist.plan({ ...production, operation: "destroy" }))).toContain(
				"baseline refused",
			)
			expect(requests).toBe(0)
		}),
	)

	it.live(
		"protects a retained API Worker while Domain migrates its old Durable Object classes",
		() =>
			Effect.gen(function* () {
				const scratch = yield* Effect.acquireRelease(
					Effect.promise(() => mkdtemp(join(tmpdir(), "checkfu-retained-plan-"))),
					(dir) => Effect.promise(() => rm(dir, { recursive: true, force: true })),
				)
				yield* Effect.acquireRelease(
					Effect.sync(() => vi.stubEnv("ALCHEMY_HOME", join(scratch, "home"))),
					() => Effect.sync(() => vi.unstubAllEnvs()),
				)
				const stage = "staging"
				const plan = yield* Alchemist.plan({
					stack: checkfuStack(Effect.void),
					stage,
					operation: "deploy",
					dev: true,
				}).pipe(
					Effect.provide(Alchemist.layer()),
					Effect.provideService(Alchemy.AlchemyContext, {
						dotAlchemy: join(scratch, "project"),
						dev: true,
						adopt: false,
					}),
				)
				const retained = [
					"Checkfu.AgentAggregate",
					"Checkfu.SessionAggregate",
					"Checkfu.AutomationRunViewViewRun",
					"Vaults.VaultAggregate",
					"Webhooks.WebhookEndpointAggregate",
				]
				const omitted = [
					"Checkfu.AgentVersionByNumberViewViewV12",
					"Checkfu.AgentVersionByNumberViewViewV12Run",
					"Checkfu.ListingProjectionV16",
					"Checkfu.ListingProjectionV16Run",
				]
				const protect = (classes: ReadonlyArray<string>) =>
					keepDurableObjects({}).pipe(
						Effect.provideService(Alchemy.Stack, Context.get(plan.context, Alchemy.Stack)),
						Effect.provide(
							Alchemy.inMemoryState({
								Checkfu: {
									[stage]: {
										ApiWorker: {
											resourceType: "Cloudflare.Worker",
											status: "created",
											fqn: "ApiWorker",
											logicalId: "ApiWorker",
											namespace: undefined,
											instanceId: "retained-api",
											providerVersion: 1,
											downstream: [],
											bindings: omitted.map((className) => ({
												sid: className,
												data: { bindings: [{ type: "durable_object_namespace", className }] },
											})),
											props: {},
											attr: {
												workerName: "checkfu-api-staging",
												durableObjectNamespaces: Object.fromEntries(
													classes.map((name) => [name, `ns-${name}`]),
												),
											},
										},
									},
								},
							}),
						),
						Effect.exit,
					)
				const migrating = yield* protect(retained)
				expect(
					Exit.isSuccess(migrating),
					Exit.isFailure(migrating) ? Cause.pretty(migrating.cause) : "",
				).toBe(true)
				const forgotten = "Checkfu.ForgottenAggregate"
				const missing = yield* protect([...retained, forgotten])
				expect(Exit.isFailure(missing) && Cause.pretty(missing.cause)).toContain(
					`ApiWorker/${forgotten}`,
				)
			}),
		{ timeout: 60_000, tags: ["acceptance"] },
	)

	it.live(
		"keeps fresh Worker exports within budget and declares no Durable Object renames",
		() =>
			Effect.gen(function* () {
				const scratch = yield* Effect.acquireRelease(
					Effect.promise(() => mkdtemp(join(tmpdir(), "checkfu-stack-exports-"))),
					(dir) => Effect.promise(() => rm(dir, { recursive: true, force: true })),
				)
				yield* Effect.acquireRelease(
					Effect.sync(() => vi.stubEnv("ALCHEMY_HOME", join(scratch, "home"))),
					() => Effect.sync(() => vi.unstubAllEnvs()),
				)
				const { byWorker: counts, datasets } = yield* Alchemist.plan({
					stack: checkfuStack(Effect.void),
					stage: "staging",
					operation: "deploy",
					dev: true,
				}).pipe(
					Effect.map(({ native }) => {
						const byWorker: Record<string, number> = {}
						const datasets: Record<string, Array<string>> = {}
						for (const [id, entry] of Object.entries(native.resources)) {
							if (entry.action !== "create" || !Cloudflare.Workers.isWorker(entry.resource)) {
								continue
							}
							const exports = new Set(["default", ...Object.keys(entry.props.exports ?? {})])
							const retiring = new Set<string>()
							// Workers with a raw entry module declare local classes through their bindings.
							for (const { data } of entry.bindings) {
								for (const { className } of data.retiringClasses ?? []) {
									retiring.add(className)
								}
								const bindings: ReadonlyArray<Cloudflare.Workers.WorkerBinding> =
									data.bindings ?? []
								for (const binding of bindings) {
									if (binding.type === "analytics_engine") {
										datasets[id] = [...(datasets[id] ?? []), binding.name]
									}
									if (binding.type === "durable_object_namespace") {
										expect(binding.renamedFrom, `${id} class ${binding.className}`).toBeUndefined()
									}
									if (
										(binding.type === "durable_object_namespace" || binding.type === "workflow") &&
										"className" in binding &&
										typeof binding.className === "string" &&
										(!("scriptName" in binding) ||
											binding.scriptName === undefined ||
											binding.scriptName === entry.props.name)
									) {
										exports.add(binding.className)
									}
								}
							}
							// The provider drops retirement classes absent from the previous Worker.
							// A fresh stage has no previous namespaces to migrate.
							for (const name of retiring) {
								exports.delete(name)
							}
							byWorker[id] = exports.size
						}
						return { byWorker, datasets }
					}),
					Effect.scoped,
					Effect.provide(Alchemist.layer()),
					Effect.provideService(Alchemy.AlchemyContext, {
						dotAlchemy: join(scratch, "staging"),
						dev: true,
						adopt: false,
					}),
				)
				expect(counts["ApiWorker"]).toBeGreaterThan(1)
				expect(counts["PiHarnessWorker"]).toBeGreaterThan(1)
				// MetricsLive declares this binding, so its absence means metrics would silently go nowhere.
				expect(datasets["ApiWorker"]).toContain("Metrics")
				const exportBudget = 100
				for (const [worker, count] of Object.entries(counts)) {
					expect(count, `${worker} has ${count} fresh exports`).toBeLessThanOrEqual(exportBudget)
				}
			}),
		60_000,
	)
})
