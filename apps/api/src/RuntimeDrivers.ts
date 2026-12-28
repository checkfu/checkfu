import { PlatformDriver } from "./Workflow/PlatformDispatch.ts"
import type { WebhookEventPublication } from "@checkfu/domain/Webhook"
import { WorkspaceId } from "@checkfu/sdk/Schemas"
import { FileExpiredDriver } from "./Files/FileObjects.do.ts"
import {
	PlatformEvents,
	RepeatsPlatformEvent,
	ResourceEvents,
	fileDeletedEvent,
} from "./ResourceEvents.ts"
import { Inbound } from "./Incoming/Inbound.ts"
import { McpEventIngress } from "./Incoming/McpEventIngress.ts"
import { McpEventRunner } from "./Incoming/McpEventRunner.ts"
import {
	AutomationPollDriver,
	AutomationScheduleDriver,
	McpEventRecoveryDriver,
} from "./Workflow/Automation.do.ts"
import { AutomationRunDriver } from "./Workflow/AutomationRun.do.ts"
import { AutomationRunExecutor } from "./Workflow/AutomationRunExecutorService.ts"
import { fireScheduleTick } from "./Workflow/AutomationScheduleFiring.ts"
import * as Context from "effect/Context"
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

export const fileDrivers = (ready: Effect.Effect<Context.Context<ResourceEvents>>) =>
	Layer.succeed(FileExpiredDriver, (fileId, workspaceId, deletedAt) =>
		Effect.flatMap(ready, (services) =>
			Context.get(
				services,
				ResourceEvents,
			)(fileDeletedEvent(fileId, WorkspaceId.make(workspaceId), deletedAt)),
		).pipe(Effect.provideService(RepeatsPlatformEvent, true)),
	)

export class SessionPlatformEvents extends Context.Service<
	SessionPlatformEvents,
	(event: WebhookEventPublication) => Effect.Effect<void>
>()("@checkfu/api/SessionPlatformEvents") {}

const hasIncomingTrigger = Effect.fnUntraced(function* (workspaceId: string, automationId: string) {
	const workspace = WorkspaceId.make(workspaceId)
	const inbound = yield* Inbound
	if (inbound !== null) {
		let cursor: string | undefined
		for (;;) {
			const page = yield* inbound.list(cursor, workspace)
			if (page.data.some((binding) => binding.automation_id === automationId)) {
				return true
			}
			if (page.next_page === null) {
				break
			}
			cursor = page.next_page
		}
	}
	const events = yield* McpEventIngress
	return (
		events !== null &&
		(yield* events.list(workspace, automationId)).some((entry) => entry.status !== "revoked")
	)
})

export const automationDrivers = (
	ready: Effect.Effect<Context.Context<AutomationRunExecutor | McpEventRunner>>,
) => {
	const executor = Effect.map(ready, Context.get(AutomationRunExecutor))
	return Layer.mergeAll(
		Layer.succeed(AutomationRunDriver, {
			resumeAfterWait: (input) => Effect.flatMap(executor, (runs) => runs.resumeAfterWait(input)),
			resumeInterruptedRun: (input) =>
				Effect.flatMap(executor, (runs) => runs.resumeInterruptedRun(input)),
			settleExhaustedRun: (input) =>
				Effect.flatMap(executor, (runs) => runs.settleExhaustedRun(input)),
			announceWait: (input) => Effect.flatMap(executor, (runs) => runs.announceWait(input)),
			settleRun: (input) => Effect.flatMap(executor, (runs) => runs.settleRun(input)),
			drivePiece: (input) => Effect.flatMap(executor, (runs) => runs.drivePiece(input)),
		}),
		Layer.succeed(PlatformDriver, (page) =>
			Effect.flatMap(executor, (runs) => runs.dispatchPlatformPage(page)),
		),
		Layer.succeed(AutomationScheduleDriver, {
			fire: (input) =>
				Effect.gen(function* () {
					const services = yield* ready
					const runs = Context.get(services, AutomationRunExecutor)
					const result = yield* fireScheduleTick(runs.startRun)(input)
					if (result.type !== "exhausted") {
						return result
					}
					const incoming = yield* Effect.provide(
						hasIncomingTrigger(input.workspaceId, input.automationId),
						services,
					)
					return incoming ? ({ type: "stop" } as const) : result
				}),
		}),
		Layer.succeed(AutomationPollDriver, {
			poll: (input) => Effect.flatMap(executor, (runs) => runs.pollAutomation(input)),
		}),
		Layer.succeed(McpEventRecoveryDriver, {
			recover: (workspaceId, subscriptionId) =>
				Effect.flatMap(ready, (services) =>
					Context.get(services, McpEventRunner).recoverSubscription(workspaceId, subscriptionId),
				),
		}),
		Layer.succeed(PlatformEvents, (event) =>
			Effect.flatMap(executor, (runs) => runs.dispatchPlatformEvent(event)),
		),
		Layer.succeed(SessionPlatformEvents, (event) => {
			const workspaceId = event.workspace_id
			if (
				workspaceId === undefined ||
				event.resource_type !== "session" ||
				(event.event_type !== "session.status_idled" &&
					event.event_type !== "session.status_terminated" &&
					(event.event_type !== "session.outputs_recorded" || event.turn === undefined))
			) {
				return Effect.void
			}
			return Effect.flatMap(executor, (runs) =>
				runs.dispatchPlatformEvent({
					workspaceId,
					eventId: event.event_id,
					eventType: event.event_type,
					resourceId: event.resource_id,
					resourceType: event.resource_type,
					occurredAt: event.occurred_at,
					...(event.turn === undefined ? {} : { originTurn: event.turn }),
				}),
			)
		}),
	)
}
