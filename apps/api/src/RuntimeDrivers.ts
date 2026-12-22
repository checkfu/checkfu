import type * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import {
	WorkspaceDeletionDriver,
	runWorkspaceDeletionStep,
} from "./Workspaces/WorkspaceDeletion.ts"
import type { WorkspaceDeletionServices } from "./Workspaces/WorkspaceDeletion.ts"
import { WorkspaceStopDriver, runWorkspaceStopStep } from "./Workspaces/WorkspaceStop.ts"

// Objects register callbacks before the services that execute them can finish building.
export const withRuntimeDrivers = <Out, E, In, Drivers>(
	graph: Layer.Layer<Out, E, In>,
	drivers: (ready: Effect.Effect<Context.Context<NoInfer<Out>>>) => Layer.Layer<Drivers>,
) =>
	Layer.suspend(() => {
		const ready = Deferred.makeUnsafe<Context.Context<Out>>()
		return graph.pipe(
			Layer.provide(drivers(Deferred.await(ready))),
			Layer.tap((services) => Deferred.succeed(ready, services)),
			Layer.tapCause((cause) => Deferred.die(ready, cause)),
		)
	})

export const workspaceDrivers = (
	ready: Effect.Effect<Context.Context<WorkspaceDeletionServices>>,
) =>
	Layer.merge(
		Layer.succeed(WorkspaceDeletionDriver, {
			step: (page) =>
				Effect.flatMap(ready, (services) =>
					Effect.provide(runWorkspaceDeletionStep(page), services),
				),
		}),
		Layer.succeed(WorkspaceStopDriver, {
			step: (page) =>
				Effect.flatMap(ready, (services) => Effect.provide(runWorkspaceStopStep(page), services)),
		}),
	)
