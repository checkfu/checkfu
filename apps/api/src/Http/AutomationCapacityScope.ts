import type { AutomationId } from "@checkfu/domain/Automation/Automation.id"
import type { AutomationCapacityId } from "@checkfu/domain/Automation/AutomationCapacity.id"
import * as Context from "effect/Context"
import type * as Effect from "effect/Effect"

type AutomationCapacityScopeService =
	| { readonly capacityId?: undefined; readonly archiveInventory?: undefined }
	| {
			readonly capacityId: AutomationCapacityId
			readonly archiveInventory: Effect.Effect<ReadonlyArray<AutomationId> | null>
	  }

/**
 * A host selecting a capacity partition supplies its complete live Automation inventory.
 * Partition Agent and Environment references along the same ownership boundary.
 */
export const AutomationCapacityScope = Context.Reference<AutomationCapacityScopeService>(
	"@checkfu/api/AutomationCapacityScope",
	{ defaultValue: () => ({}) },
)
