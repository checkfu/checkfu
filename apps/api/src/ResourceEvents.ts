import { WebhookEvents } from "@checkfu/domain/Webhook"
import type { WebhookPublicationEventType } from "@checkfu/domain/Webhook"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import { AutomationRunExecutor } from "./Workflow/AutomationRunExecutorService.ts"

interface ResourceEvent {
	readonly event_id: string
	readonly event_type: WebhookPublicationEventType
	readonly resource_type: "artifact" | "file" | "memory_store"
	readonly resource_id: string
	readonly workspace_id: WorkspaceId
	readonly occurred_at: number
}

export const fileDeletedEvent = (
	id: string,
	workspaceId: WorkspaceId,
	deletedAt: number,
): ResourceEvent => ({
	event_id: `evt_file_${id}_deleted`,
	event_type: "file.deleted",
	resource_type: "file",
	resource_id: id,
	workspace_id: workspaceId,
	occurred_at: deletedAt,
})

/** The work that made a resource, so that a chain of Automations ends: a Session's turn, or a run. */
type ResourceOrigin =
	| { readonly session_id: string; readonly turn: number }
	| { readonly automation_id: string; readonly run_id: string }

/** Tells webhooks and Automations what happened to a resource. */
export class ResourceEvents extends Context.Service<
	ResourceEvents,
	(event: ResourceEvent, origin?: ResourceOrigin) => Effect.Effect<void>
>()("@checkfu/api/ResourceEvents") {}

export const ResourceEventsNoop = Layer.succeed(ResourceEvents, () => Effect.void)

/** Publishes what happened to a resource to webhooks and automations, whichever this deployment runs. */
export const makeResourceEvents = Effect.gen(function* () {
	const webhookEvents = Option.getOrUndefined(yield* Effect.serviceOption(WebhookEvents))
	const automationExecutor = Option.getOrUndefined(
		yield* Effect.serviceOption(AutomationRunExecutor),
	)
	return (event: ResourceEvent, originSessionId?: string) =>
		Effect.gen(function* () {
			if (webhookEvents !== undefined) {
				yield* webhookEvents.publish(event)
			}
			if (automationExecutor !== undefined) {
				yield* automationExecutor.dispatchPlatformEvent({
					workspaceId: event.workspace_id,
					eventId: event.event_id,
					eventType: event.event_type,
					resourceId: event.resource_id,
					resourceType: event.resource_type,
					occurredAt: event.occurred_at,
					...(originSessionId === undefined ? {} : { originSessionId }),
				})
			}
		})
})
