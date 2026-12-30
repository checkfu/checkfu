import { makeAutomationPoll } from "../../src/Workflow/AutomationPolling.ts"
import { makeRunStart } from "../../src/Workflow/AutomationRunStart.ts"
import { withRuntimeDrivers, automationDrivers } from "../../src/RuntimeDrivers.ts"
import * as Schema from "effect/Schema"
import * as Cloudflare from "@alchemy.run/cloudflare"
import {
	AutomationId,
	McpEventRegistration,
	automationRunId,
	WorkflowHttp,
	decodeAutomationPolling,
	encodeAutomationPolling,
} from "@checkfu/domain/Automation"
import {
	CredentialId,
	MAX_VAULT_CREDENTIALS,
	VaultId,
	encodeCredentialAuth,
} from "@checkfu/domain/Vault"
import { WorkspaceId } from "@checkfu/sdk/Schemas"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Clock from "effect/Clock"
import * as Config from "effect/Config"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import * as Scope from "effect/Scope"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import { COMPATIBILITY_DATE } from "../../src/Compatibility.ts"
import { sendMcpEventRpc } from "../../src/Connection/McpEventRpc.ts"
import { makeMcpEventCallbacks } from "../../src/Incoming/McpEventCallbacks.ts"
import { makeMcpEventControl } from "../../src/Incoming/McpEventControl.ts"
import { makeMcpEventRegistration } from "../../src/Incoming/McpEventRegistrationLive.ts"
import { McpEventRunner, McpEventRunnerLive } from "../../src/Incoming/McpEventRunner.ts"
import { verifyBoundMcpEventCallback } from "../../src/Incoming/VerifyMcpEventCallback.ts"
import { PlacedObjectHost } from "../../src/PlacedDurableObjects.ts"
import { placedStub, placement } from "../../src/Placement.ts"
import { ALARM_JOBS_STATEMENTS, makeAlarmJobs } from "../../src/Sqlite/AlarmJobs.ts"
import { rowNumber, sqlOne, wrapDurableObjectSql } from "../../src/Sqlite/SqlStorage.ts"
import { TenantDOLive } from "../../src/Tenant/Tenant.do.ts"
import { TenantClient, TenantClientLocalLive } from "../../src/Tenant/TenantClient.ts"
import { AutomationDOLive } from "../../src/Workflow/Automation.do.ts"
import { AutomationClient, AutomationClientLive } from "../../src/Workflow/AutomationClient.ts"
import { AutomationRunDOLive } from "../../src/Workflow/AutomationRun.do.ts"
import { AutomationRunExecutor } from "../../src/Workflow/AutomationRunExecutorService.ts"
import { encodeAutomationScheduleJson } from "../../src/Workflow/AutomationRunRecords.ts"
import type { AutomationRunExecutorService } from "../../src/Workflow/AutomationRunExecutorService.ts"
import type { WorkerFixture } from "./WorkerFixture.ts"

type AlarmCounterShape = {
	readonly arm: (at: number, notify?: string) => Effect.Effect<{ readonly rejected: boolean }>
	readonly cancel: () => Effect.Effect<"Cancelled" | "NotScheduled" | "AlreadyExecuted">
	readonly count: () => Effect.Effect<{ readonly runs: number }>
}

class AlarmCounterDO extends Cloudflare.DurableObject<AlarmCounterDO, AlarmCounterShape>()(
	"AlarmCounterDO",
) {}

const AlarmCounterDOLive = AlarmCounterDO.make(
	Effect.map(Cloudflare.DurableObjectState, (state) => {
		const { storage } = state.raw
		const sql = wrapDurableObjectSql(storage)
		let initialized = false
		const ensureSchema = () => {
			if (initialized) {
				return
			}
			for (const stmt of ALARM_JOBS_STATEMENTS) {
				sql.exec(stmt)
			}
			sql.exec(
				"CREATE TABLE IF NOT EXISTS counter_state (id INTEGER PRIMARY KEY CHECK (id = 1), runs INTEGER NOT NULL)",
			)
			sql.exec("INSERT OR IGNORE INTO counter_state (id, runs) VALUES (1, 0)")
			sql.exec("CREATE TABLE IF NOT EXISTS executed_jobs (job_id TEXT PRIMARY KEY)")
			initialized = true
		}
		const alarms = makeAlarmJobs(sql, {
			setAlarm: (at) => storage.setAlarm(at),
			deleteAlarm: () => storage.deleteAlarm(),
		})
		const alarm: NonNullable<Cloudflare.DurableObjectShape["alarm"]> = () =>
			Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
				Effect.promise(async () => {
					ensureSchema()
					await alarms.runDue(nowMs, {
						fire_counter: async (job) => {
							if (job.payloadJson !== "null") {
								const notify = Schema.decodeSync(Schema.fromJsonString(Schema.String))(
									job.payloadJson,
								)
								const first =
									sqlOne(
										sql,
										"INSERT OR IGNORE INTO executed_jobs VALUES ('interrupted') RETURNING job_id",
									) !== undefined
								await fetch(notify + (first ? "/started" : "/resumed"))
								if (first) {
									state.raw.abort("Interrupt the first alarm delivery")
								}
							}
							sql.transaction(() => {
								sql.exec("UPDATE counter_state SET runs = runs + 1 WHERE id = 1")
								sql.exec("INSERT OR REPLACE INTO executed_jobs (job_id) VALUES (?)", job.jobId)
							})
						},
					})
				}),
			)
		return Effect.succeed<AlarmCounterShape & Cloudflare.DurableObjectShape>({
			alarm,
			arm: (at, notify) =>
				Effect.promise(async () => {
					ensureSchema()
					if (!Number.isFinite(at) || at <= 0) {
						return { rejected: true }
					}
					sql.exec("DELETE FROM executed_jobs WHERE job_id = ?", "alarm")
					await alarms.schedule({
						jobId: "alarm",
						kind: "fire_counter",
						payload: notify,
						dueAt: at,
						policy: "retry",
					})
					return { rejected: false }
				}),
			cancel: () =>
				Effect.promise(async () => {
					ensureSchema()
					if (
						sqlOne(sql, "SELECT job_id FROM executed_jobs WHERE job_id = ?", "alarm") !== undefined
					) {
						return "AlreadyExecuted" as const
					}
					const cancelled = await alarms.cancel("alarm")
					return cancelled ? ("Cancelled" as const) : ("NotScheduled" as const)
				}),
			count: () =>
				Effect.sync(() => {
					ensureSchema()
					const row = sqlOne(sql, "SELECT runs FROM counter_state WHERE id = 1")
					return { runs: row === undefined ? 0 : rowNumber(row, "runs") }
				}),
		})
	}),
)

const subscription_id = "fixture-mcp-event"
const callbackConfiguration = {
	workspace_id: WorkspaceId.make("fixture-workspace"),
	automation_id: AutomationId.make("auto_fixture_mcp"),
	vault_id: VaultId.make("fixture-vault"),
	credential_id: CredentialId.make("fixture-credential"),
	credential_revision: "fixture-authorization",
	address: "https://rpc.example.com/mcp",
	callback_url: "https://callback.example.com/incoming/fixture-mcp-event",
	event: "record.changed",
	arguments_json: '{"record":"fixture"}',
	reconcile_by_subscribe: true,
}

const signingSecret = Redacted.make("whsec_" + btoa("fixture-subscription-signing-key"))

const fixtureRegistration = McpEventRegistration.toLayer(
	Effect.gen(function* () {
		const provider = yield* Config.option(Config.String("OAUTH_PROVIDER_URL"))
		const control = makeMcpEventControl(
			{
				mcpEventRpc: (_vault, _credential, url, request) =>
					Effect.promise((signal) =>
						Option.isNone(provider)
							? Promise.resolve({ status: "refused" as const })
							: sendMcpEventRpc(
									new URL(url),
									request,
									{ headers: [["Authorization", "Bearer fixture-custody"]], valid: () => true },
									signal,
									(input, init) => fetch(new Request(provider.value, new Request(input, init))),
								),
					),
			},
			() => Effect.succeed(Option.isSome(provider)),
		)
		return makeMcpEventRegistration(control, () => Effect.succeed(signingSecret))
	}),
)

const tenantLayer = TenantClientLocalLive.pipe(
	Layer.provide(TenantDOLive.pipe(Layer.provide(PlacedObjectHost))),
)

const automationClientLayer = AutomationClientLive.pipe(
	Layer.provide(
		Layer.mergeAll(AutomationDOLive, AutomationRunDOLive).pipe(Layer.provide(PlacedObjectHost)),
	),
)

const unavailableRunExecutor = () =>
	Effect.die(new Error("Unexpected AutomationRunExecutor call in ScheduleArmingFixture."))

const visit = (url: string) => fetch(url)

const fixtureExecutorLayer = Layer.effect(
	AutomationRunExecutor,
	Effect.gen(function* () {
		const automations = yield* AutomationClient
		const visitProvider = Effect.fnUntraced(function* (path: string) {
			const provider = yield* Config.String("OAUTH_PROVIDER_URL").pipe(Effect.orDie)
			return yield* Effect.promise(() => visit(`${provider}/${path}`))
		})
		const startPollRun = makeRunStart({
			automations,
			tenants: yield* TenantClient,
			nextUuid: unavailableRunExecutor,
			syncRunListing: () => Effect.void,
			driveInBackground: unavailableRunExecutor,
		})
		return {
			startRun: ({ automation_id }) =>
				Effect.as(visitProvider("run"), {
					status: "started" as const,
					run_id: automationRunId(automation_id, 1),
					run_number: 1,
				}),
			resolveWait: unavailableRunExecutor,
			resumeAfterWait: unavailableRunExecutor,
			resumeInterruptedRun: unavailableRunExecutor,
			settleExhaustedRun: unavailableRunExecutor,
			announceWait: unavailableRunExecutor,
			settleRun: unavailableRunExecutor,
			drivePiece: unavailableRunExecutor,
			requestCancel: unavailableRunExecutor,
			eraseAutomation: unavailableRunExecutor,
			eraseRun: unavailableRunExecutor,
			recoverRun: unavailableRunExecutor,
			pollAutomation: (input) =>
				Effect.gen(function* () {
					const polling = decodeAutomationPolling(input.pollingJson ?? undefined)
					const label =
						polling && "cursor_parameter" in polling ? (polling.cursor_parameter ?? "") : ""
					const makePoll = yield* makeAutomationPoll.pipe(
						Effect.provideService(WorkflowHttp, {
							send: () =>
								Effect.gen(function* () {
									const response = yield* visitProvider(label)
									const body = yield* Effect.promise(() => response.json()).pipe(
										Effect.flatMap(Schema.decodeUnknownEffect(Schema.Json)),
										Effect.orDie,
									)
									return { output: { status: response.status, body } }
								}),
						}),
					)
					return yield* makePoll(automations, (request) =>
						startPollRun(request).pipe(
							Effect.tap((result) =>
								result.status === "started" ? visitProvider(label + "-run") : Effect.void,
							),
						),
					)(input)
				}),
			fireMcpEvent: (input) =>
				Effect.gen(function* () {
					const stub = automations.forAutomation(input.automation_id)
					const config = yield* stub.getConfig()
					if (
						config === null ||
						config.tenantId !== input.workspace_id ||
						config.status === "archived"
					) {
						return { status: "not_found" as const }
					}
					if (config.status === "paused") {
						return { status: "conflict" as const }
					}
					const existing = yield* stub.listMcpEventFirings(input.subscription_id, 500)
					const duplicate = existing.find((row) => row.firing_id === input.receipt_id)
					if (duplicate !== undefined) {
						return { status: "fired" as const, run_id: duplicate.run_id }
					}
					const runNumber = existing.length + 1
					const runId = `arun_${input.automation_id}_${runNumber}`
					yield* stub.recordMcpEventFiring({
						firing_id: input.receipt_id,
						subscription_id: input.subscription_id,
						event_id: input.delivery_digest,
						run_id: runId,
						payload_json: JSON.stringify(input.delivery),
						status: "fired",
					})
					return { status: "fired" as const, run_id: runId }
				}),
			findRecoverableStep: () => Effect.undefined,
			dispatchPlatformEvent: () => Effect.void,
			dispatchPlatformPage: unavailableRunExecutor,
		} satisfies AutomationRunExecutorService
	}),
).pipe(Layer.provide(automationClientLayer))

const runnerLayer = McpEventRunnerLive.pipe(
	Layer.provide([tenantLayer, automationClientLayer, fixtureRegistration]),
)

const services = Layer.mergeAll(
	AlarmCounterDOLive.pipe(Layer.provide(PlacedObjectHost)),
	runnerLayer,
	fixtureExecutorLayer,
).pipe(
	Layer.provideMerge(automationClientLayer),
	Layer.provideMerge(tenantLayer),
	Layer.provide(SecureRandom.layerWebCrypto),
	Layer.provideMerge(Digest.layerWebCrypto),
)

export class ScheduleArmingFixture extends Cloudflare.Worker<
	ScheduleArmingFixture,
	WorkerFixture
>()("ScheduleArmingFixture") {}

export default ScheduleArmingFixture.make(
	Effect.map(Config.option(Config.String("OAUTH_PROVIDER_URL")), (provider) => ({
		main: import.meta.url,
		compatibility: { date: COMPATIBILITY_DATE },
		dev: { port: 17_988 },
		...(Option.isNone(provider) ? {} : { env: { OAUTH_PROVIDER_URL: provider.value } }),
	})),
	Effect.gen(function* () {
		const scope = Option.getOrUndefined(yield* Effect.serviceOption(Scope.Scope))
		if (scope === undefined) {
			return yield* Effect.die(
				new Error("ScheduleArmingFixture requires an owning instance Scope."),
			)
		}
		const built = yield* Layer.buildWithScope(
			withRuntimeDrivers(services, automationDrivers),
			scope,
		)
		const runtime = yield* Cloudflare.Worker
		const where = yield* placement
		const counterStubs = placedStub(yield* AlarmCounterDO.pipe(Effect.provide(built)), where)
		const counter = () => counterStubs("counter")
		const tenants = yield* TenantClient.pipe(Effect.provide(built))
		const automations = yield* AutomationClient.pipe(Effect.provide(built))
		const runner = yield* McpEventRunner.pipe(Effect.provide(built))
		const receive = yield* makeMcpEventCallbacks({
			secrets: () => Effect.succeed([signingSecret]),
			authorization: () => Effect.succeed(callbackConfiguration.credential_revision),
			verify: verifyBoundMcpEventCallback,
		}).pipe(Effect.provide(built))
		const configureFixtures = Effect.gen(function* () {
			const { vault_id, credential_id, workspace_id, automation_id, address } =
				callbackConfiguration
			const tenant = tenants.forTenant(workspace_id)
			yield* tenant.createVault({
				id: vault_id,
				workspace_id,
				display_name: "Fixture Vault",
				metadata_json: "{}",
			})
			yield* tenants.directory.registerVaultDirectory(vault_id, workspace_id)
			yield* tenant.createCredential({
				id: credential_id,
				workspace_id,
				vault_id,
				display_name: null,
				url_claim: "fixture-mcp-url-claim",
				metadata_json: "{}",
				auth_json: encodeCredentialAuth({
					type: "static_secret",
					scope: { match: "exact", targets: [address] },
					send: { type: "header", name: "Authorization", value: "Bearer {token}" },
				}),
				max_credentials: MAX_VAULT_CREDENTIALS,
			})
			yield* tenant.confirmCredentialStored({ credential_id, vault_id })
			yield* automations.forAutomation(automation_id).upsertConfig({
				automationId: automation_id,
				tenantId: workspace_id,
				name: "Fixture workflow",
				status: "active",
				graphJson: JSON.stringify({ start: "done", nodes: { done: { type: "end" } } }),
			})
			yield* tenants.directory.registerAutomationDirectory(automation_id, workspace_id)
		})
		return {
			fetch: Effect.gen(function* () {
				const request = yield* HttpServerRequest.HttpServerRequest
				const path = new URL(request.url, "http://fixture.test").pathname
				switch (path) {
					case "/health":
						return HttpServerResponse.empty({ status: 200 })
					case "/invalid":
						return HttpServerResponse.jsonUnsafe(yield* counter().arm(0))
					case "/cancel":
						return HttpServerResponse.jsonUnsafe({ outcome: yield* counter().cancel() })
					case "/interrupt": {
						const notify = yield* Config.String("OAUTH_PROVIDER_URL").pipe(Effect.orDie)
						yield* counter().arm((yield* Clock.currentTimeMillis) + 250, notify)
						return HttpServerResponse.empty({ status: 202 })
					}
					case "/arm":
					case "/arm-deferred": {
						const delay = path === "/arm" ? 250 : 20_000
						const at = (yield* Clock.currentTimeMillis) + delay
						yield* counter().arm(at)
						return HttpServerResponse.jsonUnsafe({ at }, { status: 202 })
					}
					case "/count":
						return HttpServerResponse.jsonUnsafe(yield* counter().count())
					case "/mcp/configure":
						yield* configureFixtures
						yield* tenants
							.forTenant(callbackConfiguration.workspace_id)
							.configureMcpEventSubscription({
								id: subscription_id,
								configuration: callbackConfiguration,
							})
						yield* tenants.directory.registerMcpEventSubscriptionDirectory(
							subscription_id,
							callbackConfiguration.workspace_id,
						)
						yield* runner.onConfigured(callbackConfiguration.workspace_id, subscription_id)
						return HttpServerResponse.empty({ status: 202 })
					case "/mcp/callback":
					case "/mcp/callback-lost": {
						const reply = yield* receive(
							subscription_id,
							new Headers(request.headers),
							new Uint8Array(yield* request.arrayBuffer),
						)
						if (reply.status === 200 && path === "/mcp/callback-lost") {
							return yield* Effect.sleep("60 seconds").pipe(
								Effect.as(HttpServerResponse.empty({ status: 504 })),
							)
						}
						return HttpServerResponse.jsonUnsafe(reply.body, { status: reply.status })
					}
					case "/mcp/run-count": {
						const firings = yield* automations
							.forAutomation(callbackConfiguration.automation_id)
							.listMcpEventFirings(subscription_id, 500)
						return HttpServerResponse.jsonUnsafe({ runs: firings.length })
					}
					case "/mcp/revoke":
						yield* tenants
							.forTenant(callbackConfiguration.workspace_id)
							.revokeMcpEventSubscription(subscription_id)
						yield* runner.onRevoked(callbackConfiguration.workspace_id, subscription_id)
						return HttpServerResponse.empty({ status: 202 })
					case "/mcp/state": {
						yield* runner.recoverSubscription(callbackConfiguration.workspace_id, subscription_id)
						const state = yield* tenants
							.forTenant(callbackConfiguration.workspace_id)
							.getMcpEventSubscription(subscription_id)
						return HttpServerResponse.jsonUnsafe({
							status: state?.status ?? "unconfigured",
							attempt: state?.attempt ?? 0,
							cleanup: state?.cleanup ?? "idle",
							lease: state?.lease ?? null,
						})
					}
					case "/polling": {
						const { automation_id, workspace_id } = callbackConfiguration
						const automation = automations.forAutomation(automation_id)
						const definition = {
							name: "Fixture workflow",
							description: null,
							agent_id: "",
							agent_version: 0,
							environment_id: "",
							text: "",
							schedule_json: encodeAutomationScheduleJson({
								type: "once",
								at: (yield* Clock.currentTimeMillis) + 1000,
							}),
							graph_json: JSON.stringify({ start: "done", nodes: { done: { type: "end" } } }),
							polling_json: encodeAutomationPolling({
								url: "https://example.com/items",
								every_seconds: 60,
								cursor_parameter: yield* request.text,
							}),
							platform_config_json: null,
							session_inputs_json: "{}",
						}
						const written =
							(yield* automation.getConfig()) === null
								? yield* automation.create({
										automationId: automation_id,
										workspace: workspace_id,
										parentSessionId: null,
										scheduleCron: null,
										metadata: "{}",
										definition,
										marks: {},
									})
								: yield* automation.publishRevision({
										workspace: workspace_id,
										revision: 1,
										allowArchived: false,
										scheduleCron: null,
										definition: {
											...definition,
											schedule_json: null,
											graph_json: JSON.stringify({
												start: "new",
												nodes: { new: { type: "end", result: "edited" } },
											}),
										},
									})
						if (written.kind !== "created" && written.kind !== "committed") {
							return HttpServerResponse.empty({ status: 409 })
						}
						return HttpServerResponse.empty({ status: 202 })
					}
					default:
						return HttpServerResponse.empty({ status: 404 })
				}
			}).pipe(Effect.provideService(RuntimeContext, runtime), Effect.orDie),
		}
	}),
)
