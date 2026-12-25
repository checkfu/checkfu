import { SessionId, VaultId } from "@checkfu/sdk/Schemas"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { mintConnectToken } from "../Connection/ConnectToken.ts"
import { OAuthClientRegistry } from "../Connection/OAuthClientRegistry.ts"
import { connectServicesRefusal } from "../Http/ConnectLinks.ts"
import { decodeSessionExtendedContext } from "../Session/SessionSnapshotCodec.ts"
import { TokenSigning } from "../Session/TokenSigning.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import type { ConnectionLink } from "../Workspace/ConnectionRequestTool.ts"
import { conversationChannel, InboundChannels } from "./InboundChannels.ts"
import { runningTurn } from "./SessionTurn.ts"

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
		const running = yield* runningTurn(sessionId, turn)
		if (running.ended !== undefined) {
			return refused(running.ended)
		}
		const {
			channel_conversation: conversation,
			connect_vault: vault,
			connect_link: link,
		} = decodeSessionExtendedContext(running.details.system_context_json)
		const channels = yield* InboundChannels
		if (vault === undefined) {
			return refused(NO_LINK)
		}
		const tenants = yield* TenantClient
		const { workspace } = yield* running.owner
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
