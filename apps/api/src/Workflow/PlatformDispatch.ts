import { decodePlatformAutomationConfig } from "@checkfu/domain/Automation"
import type { AutomationStore } from "./AutomationStore.ts"
import type { TenantClientService } from "../Tenant/TenantClient.ts"
import { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"

/** Each alarm continues one scan page or retries one recipient of the original event. */
export const PlatformPage = Schema.Struct({
	event: Schema.Struct({
		workspaceId: WorkspaceId,
		eventId: Schema.String,
		eventType: Schema.String,
		resourceId: Schema.String,
		resourceType: Schema.String,
		occurredAt: Schema.Finite,
		originSessionId: Schema.optionalKey(Schema.String),
		automationId: Schema.optionalKey(Schema.String),
	}),
	attempt: Schema.String,
	after: Schema.String,
	retry: Schema.optionalKey(Schema.String),
	first: Schema.optionalKey(
		Schema.Array(Schema.Struct({ id: Schema.String, epoch: Schema.NullOr(Schema.Int) })),
	),
})
export type PlatformPage = typeof PlatformPage.Type
export type DeliverPlatformPage = (page: PlatformPage) => Effect.Effect<ReadonlyArray<PlatformPage>>

/** Connects the dispatcher object's alarms to the API's run executor. */
export class PlatformDriver extends Context.Service<PlatformDriver, DeliverPlatformPage>()(
	"@checkfu/api/Workflow/PlatformDriver",
) {}

/** Invalidate before changing the owner. A stale reader cannot commit against a different epoch. */
export const patchAutomationDetails = (
	store: AutomationStore,
	tenants: TenantClientService | undefined,
	patch: Parameters<AutomationStore["patchDetails"]>[0],
) =>
	Effect.gen(function* () {
		if (patch.platform_config_json === undefined || !tenants) {
			return store.patchDetails(patch)
		}
		const config = store.getConfig()
		if (!config) {
			return store.patchDetails(patch)
		}
		const { automationId: id, tenantId: workspace } = config
		const tenant = tenants.forTenant(workspace)
		const { details, epoch } = yield* Effect.acquireUseRelease(
			Effect.sync(store.beginPlatformEdit),
			() =>
				Effect.gen(function* () {
					const epoch = yield* tenant.editingPlatform(id, workspace)
					return { details: store.patchDetails(patch), epoch }
				}),
			(finish) => Effect.sync(finish),
		)
		const snapshot = store.getDetails()
		if (epoch !== 0 && !snapshot.platformEditing) {
			yield* tenant.indexPlatform({
				id,
				workspace,
				epoch,
				events: decodePlatformAutomationConfig(snapshot.platform_config_json ?? undefined).map(
					(trigger) => trigger.event,
				),
			})
		}
		return details
	})
