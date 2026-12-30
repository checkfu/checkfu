import { WebhookEvents } from "@checkfu/domain/Webhook"
import type { WebhookPublicationEventType } from "@checkfu/domain/Webhook"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import type { TenantClientService } from "./Tenant/TenantClient.ts"
import type { TenantArtifactRecord } from "./Tenant/TenantStore.ts"
import type { PlatformEventInput } from "./Workflow/AutomationRunExecutorService.ts"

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
export const ResourceOrigin = Schema.Union([
	Schema.Struct({ session_id: Schema.String, turn: Schema.Finite }),
	Schema.Struct({ automation_id: Schema.String, run_id: Schema.String }),
])
type ResourceOrigin = typeof ResourceOrigin.Type

/** The Automation run that this work belongs to, for a resource made before its Session exists. */
export const ProducingRun = Context.Reference<
	Extract<ResourceOrigin, { readonly run_id: string }> | undefined
>("@checkfu/api/ProducingRun", { defaultValue: () => undefined })

/** Whether the caller sends an event again when handing it to Automations fails, so it must hear of that. */
export const RepeatsPlatformEvent = Context.Reference<boolean>(
	"@checkfu/api/RepeatsPlatformEvent",
	{
		defaultValue: () => false,
	},
)

/** Hands an event to the Automations of its workspace. Objects get it before the run executor is built. */
export class PlatformEvents extends Context.Service<
	PlatformEvents,
	(event: PlatformEventInput) => Effect.Effect<void>
>()("@checkfu/api/PlatformEvents") {}

/** Tells webhooks and Automations what happened to a resource. */
export class ResourceEvents extends Context.Service<
	ResourceEvents,
	(event: ResourceEvent, origin?: ResourceOrigin | null) => Effect.Effect<void>
>()("@checkfu/api/ResourceEvents") {}

/** Only the latest HTTP version has a receipt. Deliver it before any writer advances the version. */
export const artifactNotifications = (
	tenants: TenantClientService,
	publishEvent: ResourceEvents["Service"],
) => {
	const announceVersion = Effect.fn("Artifacts.announceVersion")(function* (
		workspaceId: WorkspaceId,
		state: TenantArtifactRecord,
		version: number,
		created = false,
	) {
		const { id } = state
		const first = version === 1
		const pending = first ? state.pending_creation : state.pending_version_at !== undefined
		if (!pending && !created) {
			return
		}
		const event = first ? "artifact.created" : "artifact.version_added"
		yield* publishEvent(
			{
				event_id: `evt_artifact_${id}_${version}`,
				event_type: event,
				resource_type: "artifact",
				resource_id: id,
				workspace_id: workspaceId,
				occurred_at: first ? state.created_at : (state.pending_version_at ?? state.updated_at),
			},
			created ? undefined : null,
		).pipe(Effect.provideService(RepeatsPlatformEvent, pending === true))
		if (pending) {
			yield* tenants.forTenant(workspaceId).confirmResourceEvent(id, event, version)
		}
	})

	const beforeVersion = (workspace: WorkspaceId, state: TenantArtifactRecord) =>
		Effect.gen(function* () {
			if (state.pending_creation) {
				yield* announceVersion(workspace, state, 1)
			}
			if (state.pending_version_at !== undefined) {
				yield* announceVersion(workspace, state, state.version)
			}
		})

	return { announceVersion, beforeVersion }
}

export const ResourceEventsLive = Layer.effect(
	ResourceEvents,
	Effect.gen(function* () {
		const webhookEvents = yield* WebhookEvents
		const dispatch = yield* PlatformEvents
		return (event, given) =>
			Effect.gen(function* () {
				// A replay with an explicit null has no producer, even when another run retries it.
				const origin = given === undefined ? yield* ProducingRun : given
				yield* webhookEvents.publish(event)
				yield* dispatch({
					workspaceId: event.workspace_id,
					eventId: event.event_id,
					eventType: event.event_type,
					resourceId: event.resource_id,
					resourceType: event.resource_type,
					occurredAt: event.occurred_at,
					...(origin === undefined || origin === null
						? {}
						: "run_id" in origin
							? { automationId: origin.automation_id, originRunId: origin.run_id }
							: { originSessionId: origin.session_id, originTurn: origin.turn }),
				})
			})
	}),
)

/**
 * Announces a change that is already saved, so an event that cannot be sent does not fail it.
 * Not for a caller that sends the event again after a failure, nor for a created File, Artifact or version or a
 * Session forked with an idempotency key: there the failed request is what makes its client repeat it.
 */
export const announceSaved =
	<
		Event extends {
			readonly event_type: string
			readonly resource_id: string
			readonly workspace_id?: string
		},
		Rest extends ReadonlyArray<unknown>,
	>(
		publish: (event: Event, ...rest: Rest) => Effect.Effect<void>,
	) =>
	(event: Event, ...rest: Rest) =>
		publish(event, ...rest).pipe(
			Effect.catchCause((cause) =>
				Effect.logWarning(
					"Event not published",
					event.event_type,
					event.resource_id,
					event.workspace_id,
					cause,
				),
			),
		)

export const ResourceEventsNoop = Layer.succeed(ResourceEvents, () => Effect.void)
