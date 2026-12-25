import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import { TenantClient } from "../../src/Tenant/TenantClient.ts"

/** Leaves live Automations with an archived Agent, which the API refuses to do but older data holds. */
export const archiveUsedAgent = Effect.fnUntraced(function* (
	agentId: string,
	automationIds: ReadonlyArray<string>,
) {
	const tenant = (yield* TenantClient).forTenant(DEFAULT_WORKSPACE_ID)
	yield* Effect.forEach(automationIds, (id) => tenant.clearAutomationResourceRefs(id), {
		discard: true,
	})
	const { status } = yield* tenant.archiveAgentV2({ id: agentId })
	if (status !== "ok") {
		return yield* Effect.die(new Error(`Agent ${agentId} was not archived: ${status}`))
	}
})
