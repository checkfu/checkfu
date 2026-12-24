import { AgentId } from "@checkfu/sdk/Schemas"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import type * as Digest from "effect/crypto/Digest"
import * as Effect from "effect/Effect"
import { idempotentId, workspaceCreationScope } from "../ResourceIds.ts"
import type { TenantStub } from "../Tenant/TenantClient.ts"

/**
 * The agent a workspace keeps under a caller's key: its active one, or the ID the key's next agent
 * takes. The ID comes from the key, so two creates at once make one agent; once a key's agent is
 * archived, the next takes the next generation's ID.
 */
export const keyedAgent = Effect.fnUntraced(function* (
	digest: Digest.Digest["Service"],
	tenant: Pick<TenantStub, "getAgentV2">,
	key: string,
	workspaceId: WorkspaceId,
) {
	for (let generation = 0; ; generation++) {
		const id = AgentId.make(
			yield* idempotentId(digest, "agent", [
				"key",
				"agent",
				"id",
				...workspaceCreationScope(workspaceId),
				key,
				generation,
			]),
		)
		const head = yield* tenant.getAgentV2(id)
		if (head === null || head.status === "active") {
			return { id, head }
		}
	}
})
