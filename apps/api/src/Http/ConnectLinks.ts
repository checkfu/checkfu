import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import type { OAuthClientRegistryCalls } from "../Connection/OAuthClientRegistry.ts"
import { offeredSignIns } from "./OAuthClientsHandlers.ts"

/** Why a connect link cannot offer one of `services` in the workspace, or null when it can offer them all. */
export const connectServicesRefusal = Effect.fnUntraced(function* (
	clients: OAuthClientRegistryCalls | null,
	workspaceId: WorkspaceId,
	services: ReadonlyArray<string>,
) {
	const { connectService } = yield* Effect.promise(() => import("../Connection/Catalog.ts"))
	const unknown = services.find((id) => connectService(id) === null)
	if (unknown !== undefined) {
		return `Service ${unknown} is not a catalog service an end user can connect.`
	}
	const keyless = services.filter((id) => connectService(id)?.credentials.length === 0)
	const signIns = keyless.length === 0 ? null : yield* offeredSignIns(clients, workspaceId, keyless)
	const refused = keyless.find((id) => signIns?.has(id) !== true)
	return refused === undefined
		? null
		: `Service ${refused} has no key an end user can connect, and the workspace has no OAuth client that can sign them in to it. Register one at /v1/oauth_clients first.`
})
