import { ChannelConversationId } from "@checkfu/sdk/Api"
import type { FileId } from "@checkfu/domain/File"
import { DEFAULT_WORKSPACE_ID, SessionId, WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { SessionClient } from "../Session/SessionClient.ts"
import { decodeSessionExtendedContext } from "../Session/SessionSnapshotCodec.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import type { SentChannelMessage } from "../Workspace/ChannelMessageTool.ts"
import { makeWithFileLinks } from "./ChatFiles.ts"
import { conversationChannel, InboundChannels } from "./InboundChannels.ts"

const isSessionId = Schema.is(SessionId)
const isConversationId = Schema.is(ChannelConversationId)

const refused = (message: string): SentChannelMessage => ({ ok: false, message })

export const sessionChannelMessage = (
	sessionId: string,
	turn: number,
	conversationId: string,
	text: string,
	files: ReadonlyArray<FileId>,
	takeReplies = false,
) =>
	Effect.gen(function* () {
		const channels = yield* InboundChannels
		if (channels === null) {
			return refused("Channels are unavailable on this deployment.")
		}
		if (!isSessionId(sessionId) || (conversationId !== "" && !isConversationId(conversationId))) {
			return refused("conversation_id must be a chc_ ID the channel issued.")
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
		const own = decodeSessionExtendedContext(details.system_context_json).channel_conversation
		if (takeReplies && own !== undefined) {
			return refused(
				"This session answers the channel conversation it started from, so it cannot take the replies of another. Send the message without take_replies.",
			)
		}
		const target = conversationId === "" ? own : conversationId
		if (target === undefined) {
			return refused(
				"This session did not start from a channel conversation. Pass the conversation_id of one.",
			)
		}
		const meta = yield* stub.getMeta()
		const workspace =
			meta.tenantId === ""
				? (yield* (yield* TenantClient).resolveSessionWorkspace(sessionId)) || DEFAULT_WORKSPACE_ID
				: meta.tenantId
		const channel = conversationChannel(target)
		const origin =
			files.length === 0 ? null : yield* channels.apiOrigin(channel, WorkspaceId.make(workspace))
		if (files.length > 0 && origin === null) {
			return refused(
				"This channel cannot link to files yet: it was set up before it could. Any update to the channel turns it on. The message was not sent.",
			)
		}
		const sent = yield* channels.send(
			channel,
			WorkspaceId.make(workspace),
			target,
			yield* (yield* makeWithFileLinks)(
				WorkspaceId.make(workspace),
				origin ?? undefined,
				text,
				files,
				sessionId,
			),
			meta.agentId,
			takeReplies ? sessionId : null,
		)
		switch (sent.status) {
			case "sent":
				return {
					ok: true,
					id: sent.id,
					conversation_id: sent.conversationId,
				} satisfies SentChannelMessage
			case "unrelated":
				return refused(
					"That conversation belongs to a channel bound to another agent, so this session cannot post to it.",
				)
			case "too_long":
				return refused(
					`The message is longer than the ${sent.limit} characters this channel accepts.`,
				)
			case "rate_limited":
				return refused(
					"This conversation has had too many messages in the last minute. Send fewer, longer messages.",
				)
			case "unavailable":
				return refused("The channel's credential is unavailable; try again later.")
			case "refused":
				return refused(
					"The channel refused the message or could not be reached. The bot may have been removed from the conversation.",
				)
			default:
				return refused("No stored conversation has that ID.")
		}
	}).pipe(
		Effect.catchCause((cause) =>
			Effect.andThen(
				Effect.logError("Sending a channel message failed", cause),
				Effect.succeed(refused("Sending the message failed; try again.")),
			),
		),
	)
