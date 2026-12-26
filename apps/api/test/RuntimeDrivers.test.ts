import { McpEventRunner } from "../src/Incoming/McpEventRunner.ts"
import {
	AutomationPollDriver,
	AutomationScheduleDriver,
	McpEventRecoveryDriver,
} from "../src/Workflow/Automation.do.ts"
import { AutomationRunDriver } from "../src/Workflow/AutomationRun.do.ts"
import { FileStore } from "../src/Files/FileStore.ts"
import { RepoClient } from "../src/Repo/RepoClient.ts"
import { EnvironmentLayerObjects } from "../src/Workspace/EnvironmentLayerObjects.ts"
import { ArtifactStore } from "../src/Artifacts/ArtifactStore.ts"
import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import { expect, it } from "@effect/vitest"
import * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import { WebhookDeliveryStore } from "../src/Webhooks/WebhookDeliveryStore.ts"
import { VaultCustodySettler } from "../src/Connection/VaultCustodySettler.ts"
import {
	withRuntimeDrivers,
	workspaceDrivers,
	automationDrivers,
	SessionPlatformEvents,
} from "../src/RuntimeDrivers.ts"
import { SessionRunner } from "../src/Session/SessionRunner.ts"
import { TenantClient, makeTenantClientFromStores } from "../src/Tenant/TenantClient.ts"
import { AutomationRunExecutor } from "../src/Workflow/AutomationRunExecutorService.ts"
import {
	WorkspaceDeletionDriver,
	WorkspaceDeletionStep,
	firstWorkspaceDeletionStep,
} from "../src/Workspaces/WorkspaceDeletion.ts"
import { WorkspaceStopDriver, firstWorkspaceStopStep } from "../src/Workspaces/WorkspaceStop.ts"

const callbacks = Layer.effectContext(
	Effect.gen(function* () {
		const deletion = yield* WorkspaceDeletionDriver
		const stop = yield* WorkspaceStopDriver
		return Context.make(WorkspaceDeletionDriver, deletion).pipe(
			Context.add(WorkspaceStopDriver, stop),
		)
	}),
)

it.effect("replays a saved workspace page with only the restoring runtime's services", () =>
	Effect.gen(function* () {
		const calls: Array<string> = []
		const runtime = (name: string) => {
			const tenants = makeTenantClientFromStores(() => {
				throw new Error("No active workspace")
			})
			const graph = Layer.mergeAll(
				callbacks,
				Layer.succeed(TenantClient, {
					...tenants,
					directory: {
						...tenants.directory,
						getWorkspace: (id) =>
							Effect.sync(() => {
								calls.push(`${name}:${id}`)
								if (calls.length === 1) {
									throw new Error("Temporary directory failure")
								}
								return null
							}),
					},
				}),
				Layer.mock(SessionRunner, {}),
				Layer.mock(AutomationRunExecutor, {}),
				Layer.succeed(RepoClient, {
					forLineage: () => {
						throw new Error("No repository")
					},
				}),
				Layer.mock(VaultCustodySettler, {}),
				Layer.mock(FileStore, {}),
				Layer.mock(ArtifactStore, {}),
				Layer.mock(EnvironmentLayerObjects, {}),
				Layer.mock(WebhookDeliveryStore, {}),
			)
			return Layer.build(withRuntimeDrivers(graph, workspaceDrivers))
		}
		const saved = JSON.stringify(firstWorkspaceDeletionStep(DEFAULT_WORKSPACE_ID))
		const restore = () => Schema.decodeSync(Schema.fromJsonString(WorkspaceDeletionStep))(saved)
		const stop = firstWorkspaceStopStep({
			id: DEFAULT_WORKSPACE_ID,
			stop_requested_at: 3,
			admission_changed_at: 1,
		})
		const a = yield* runtime("A")
		yield* Effect.scoped(
			Effect.gen(function* () {
				const b = yield* runtime("B")
				expect(
					Exit.isFailure(
						yield* Effect.exit(Context.get(b, WorkspaceDeletionDriver).step(restore())),
					),
				).toBe(true)
				yield* Context.get(a, WorkspaceStopDriver).step(stop)
				yield* Context.get(b, WorkspaceStopDriver).step(stop)
			}),
		)
		expect(yield* Context.get(a, WorkspaceDeletionDriver).step(restore())).toBeNull()
		yield* Context.get(a, WorkspaceStopDriver).step(stop)
		expect(calls).toEqual([
			"B:ws_default",
			"A:ws_default",
			"B:ws_default",
			"A:ws_default",
			"A:ws_default",
		])
	}),
)

it.effect("fails registered callbacks when the runtime cannot finish building", () =>
	Effect.gen(function* () {
		const registered = yield* Deferred.make<typeof WorkspaceStopDriver.Service>()
		const runtime = Layer.mergeAll(
			Layer.succeed(
				TenantClient,
				makeTenantClientFromStores(() => {
					throw new Error("No active workspace")
				}),
			),
			Layer.mock(SessionRunner, {}),
			Layer.mock(AutomationRunExecutor, {}),
			Layer.succeed(RepoClient, {
				forLineage: () => {
					throw new Error("No repository")
				},
			}),
			Layer.mock(VaultCustodySettler, {}),
			Layer.mock(FileStore, {}),
			Layer.mock(ArtifactStore, {}),
			Layer.mock(EnvironmentLayerObjects, {}),
			Layer.mock(WebhookDeliveryStore, {}),
			Layer.effectDiscard(
				Effect.gen(function* () {
					yield* Deferred.succeed(registered, yield* WorkspaceStopDriver)
					return yield* Effect.fail("runtime unavailable")
				}),
			),
		)
		const built = yield* Effect.exit(Layer.build(withRuntimeDrivers(runtime, workspaceDrivers)))
		expect(Exit.isFailure(built)).toBe(true)
		const driver = yield* Deferred.await(registered)
		const step = firstWorkspaceStopStep({
			id: DEFAULT_WORKSPACE_ID,
			stop_requested_at: 3,
			admission_changed_at: 1,
		})
		expect(Exit.isFailure(yield* Effect.exit(driver.step(step)))).toBe(true)
	}),
)

const event = {
	workspace_id: DEFAULT_WORKSPACE_ID,
	event_type: "session.status_terminated",
	event_id: "evt_1",
	resource_type: "session",
	resource_id: "sess_1",
	occurred_at: 100,
} as const

it.effect("never acknowledges an eligible Session event when startup fails", () =>
	Effect.gen(function* () {
		const dispatch = yield* SessionPlatformEvents
		yield* dispatch({ ...event, event_type: "session.status_run_started" })
		expect(Exit.isFailure(yield* Effect.exit(dispatch(event)))).toBe(true)
	}).pipe(Effect.provide(automationDrivers(Effect.die(new Error("Startup failed"))))),
)

it.effect("restores the same alarm identities in separate Worker graphs", () =>
	Effect.gen(function* () {
		const calls: Array<string> = []
		const runtime = (name: string) => {
			const record = (id: string) =>
				Effect.sync(() => {
					calls.push(`${name}:${id}`)
				})
			const graph = Layer.mergeAll(
				Layer.effectContext(
					Effect.context<
						| AutomationRunDriver
						| AutomationScheduleDriver
						| AutomationPollDriver
						| McpEventRecoveryDriver
						| SessionPlatformEvents
					>(),
				),
				Layer.mock(AutomationRunExecutor, {
					resumeAfterWait: ({ waitId }) => record(waitId),
					resumeInterruptedRun: ({ runId }) => record(runId),
					settleExhaustedRun: ({ runId }) => record(runId),
					announceWait: ({ runId }) => record(runId),
					settleRun: ({ runId }) => record(runId),
					startRun: ({ scheduled_at }) =>
						Effect.as(record(String(scheduled_at)), {
							status: "started",
							run_id: "arun_auto_1_1",
							run_number: 1,
						} as const),
					pollAutomation: ({ automationId }) =>
						Effect.as(record(automationId), { type: "stop" } as const),
					dispatchPlatformEvent: ({ eventId }) => record(eventId),
				}),
				Layer.mock(McpEventRunner, { recoverSubscription: (_workspace, id) => record(id) }),
			)
			return Layer.build(withRuntimeDrivers(graph, automationDrivers))
		}
		const replay = Effect.gen(function* () {
			const schedule = yield* AutomationScheduleDriver
			const runs = yield* AutomationRunDriver
			const mcp = yield* McpEventRecoveryDriver
			const poller = yield* AutomationPollDriver
			const dispatch = yield* SessionPlatformEvents
			const tick = {
				automationId: "auto_1",
				workspaceId: DEFAULT_WORKSPACE_ID,
				status: "active",
				scheduledAt: 1000,
			} as const
			yield* schedule.fire({
				...tick,
				scheduleJson: JSON.stringify({ type: "once", at: tick.scheduledAt }),
			})
			yield* runs.resumeAfterWait({
				runId: "run_1",
				waitId: "wait_1",
				resolution: "{}",
				timedOut: false,
			})
			yield* runs.resumeInterruptedRun!({ runId: "run_2" })
			yield* runs.settleExhaustedRun!({ runId: "run_3" })
			yield* runs.announceWait!({ runId: "run_4" })
			yield* poller.poll({ ...tick, pollingJson: null })
			yield* mcp.recover(DEFAULT_WORKSPACE_ID, "sub_1")
			yield* dispatch(event)
			yield* dispatch({ ...event, event_type: "session.status_run_started" })
		})
		const a = yield* runtime("A")
		yield* Effect.scoped(
			Effect.gen(function* () {
				const b = yield* runtime("B")
				yield* Effect.provide(replay, a)
				yield* Effect.provide(replay, b)
			}),
		)
		yield* Effect.provide(replay, a)
		const ids = ["1000", "wait_1", "run_2", "run_3", "run_4", "auto_1", "sub_1", "evt_1"]
		expect(calls).toEqual(["A", "B", "A"].flatMap((name) => ids.map((id) => `${name}:${id}`)))
	}),
)
