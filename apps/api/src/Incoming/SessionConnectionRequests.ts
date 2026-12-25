import { DEFAULT_WORKSPACE_ID, SessionId, VaultId, WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { mintConnectToken } from "../Connection/ConnectToken.ts"
import { OAuthClientRegistry } from "../Connection/OAuthClientRegistry.ts"
import { connectServicesRefusal } from "../Http/ConnectLinks.ts"
import { SessionClient } from "../Session/SessionClient.ts"
import { decodeSessionExtendedContext } from "../Session/SessionSnapshotCodec.ts"
import { TokenSigning } from "../Session/TokenSigning.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import type { ConnectionLink } from "../Workspace/ConnectionRequestTool.ts"
import { conversationChannel, InboundChannels } from "./InboundChannels.ts"

const isSessionId = Schema.is(SessionId)
const LINK_MINUTES = 15

const refused = (message: string): ConnectionLink => ({ ok: false, message })
const NO_LINK =
	"No sign-in link can be made in this conversation: it has no vault of its own for one person. Tell the person the account is not connected."

export const sessionConnectionRequest = (sessionId: string, turn: number, service: string) =>
	Effect.gen(function* () {
		if (!isSessionId(sessionId)) {
			return refused(NO_LINK)
		}
		const sessions = yield* SessionClient
		const stub = sessions.forSession(sessionId)
		const state = yield* stub.getState()
		const details = yield* stub.getDetails()
		if (details.deleted || details.archived || state.status === "terminated") {
			return refused("The session has ended.")
		}
		if (state.status !== "running" || state.turn !== turn || details.interrupted) {
			return refused("The turn is no longer running.")
		}
		const {
			channel_conversation: conversation,
			connect_vault: vault,
			connect_link: link,
		} = decodeSessionExtendedContext(details.system_context_json)
		const channels = yield* InboundChannels
		if (vault === undefined) {
			return refused(NO_LINK)
		}
		const tenants = yield* TenantClient
		const meta = yield* stub.getMeta()
		const workspace = WorkspaceId.make(
			meta.tenantId === ""
				? (yield* tenants.resolveSessionWorkspace(sessionId)) || DEFAULT_WORKSPACE_ID
				: meta.tenantId,
		)
		const origin =
			link !== undefined
				? link.origin
				: channels === null || conversation === undefined
					? null
					: yield* channels.connectOrigin(
							conversationChannel(conversation),
							workspace,
							conversation,
						)
		const held = yield* tenants.forTenant(workspace).getVault(vault)
		if (
			origin === null ||
			held === null ||
			held.status !== "active" ||
			held.workspace_id !== workspace
		) {
			return refused(NO_LINK)
		}
		const unconnectable = yield* connectServicesRefusal(yield* OAuthClientRegistry, workspace, [
			service,
		])
		if (unconnectable !== null) {
			return refused(unconnectable)
		}
		const keys = yield* (yield* TokenSigning)("connect")
		const exp = Math.floor((yield* Clock.currentTimeMillis) / 1000) + LINK_MINUTES * 60
		const token = yield* Effect.promise(() =>
			mintConnectToken(
				{
					workspace_id: workspace,
					vault_id: VaultId.make(vault),
					services: [service],
					return_url: link?.return_url ?? null,
					exp,
				},
				keys,
			),
		)
		return {
			ok: true,
			url: `${origin}/connect/${token}`,
			minutes: LINK_MINUTES,
		} satisfies ConnectionLink
	}).pipe(
		Effect.catchCause((cause) =>
			Effect.andThen(
				Effect.logError("Making a connect link failed", cause),
				Effect.succeed(refused("The sign-in link could not be made; try again.")),
			),
		),
	)
