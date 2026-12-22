import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import { expect, it } from "@effect/vitest"
import * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import { VaultCustodySettler } from "../src/Connection/VaultCustodySettler.ts"
import { withRuntimeDrivers, workspaceDrivers } from "../src/RuntimeDrivers.ts"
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
				Layer.mock(VaultCustodySettler, {}),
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
			Layer.mock(VaultCustodySettler, {}),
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
