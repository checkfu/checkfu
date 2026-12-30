import { createFetchClient } from "@checkfu/sdk/fetch"
import { WORKSPACE_HEADER, WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"
import { dashboardFetch } from "./dashboard-fetch.ts"
import { deploymentApiUrl } from "./deployment-api-url.ts"
import { isCurrentKey } from "./signed-in-key.ts"

const verified = Schema.decodeUnknownSync(
	Schema.Struct({
		type: Schema.Literal("authentication_verified"),
		workspace_id: Schema.optionalKey(WorkspaceId),
	}),
)

export const projectTarget = async () => {
	const [apiUrl, session, verification] = await Promise.all([
		deploymentApiUrl(),
		dashboardFetch("/auth/session"),
		dashboardFetch("/v1/auth/verify"),
	])
	if (!session.ok || !isCurrentKey(session) || !verification.ok) {
		throw new Error("Reload this tab to verify your workspace before exporting.")
	}
	const { workspace_id: workspaceId } = verified(await verification.json())
	// Another tab can change the workspace cookie between the reads of one export.
	const request = createFetchClient({
		fetch: dashboardFetch,
		...(workspaceId === undefined ? {} : { headers: { [WORKSPACE_HEADER]: workspaceId } }),
	})
	return { apiUrl, workspaceId, request }
}
