import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import type { TenantClient } from "../Tenant/TenantClient.ts"
import { reject } from "./HttpHelpers.ts"

/** Resolve after checking create receipts, so retries keep the original session pin. */
export const profileVersion = Effect.fnUntraced(function* (
	tenants: TenantClient["Service"],
	workspace: WorkspaceId,
	id: string,
	profile: string,
	version: number | null,
) {
	if (version !== null) {
		return yield* reject(400, "Choose an agent profile or a version, not both.")
	}
	const [found] = yield* tenants.forTenant(workspace).agentProfiles(workspace, id, profile)
	if (!found) {
		return yield* reject(404, "Agent profile not found.")
	}
	return found.version
})
