import { ChannelConversationId } from "@checkfu/sdk/Api"
import type { FileId } from "@checkfu/domain/File"
import { decodeSessionOverrides, sessionToolConfiguration } from "@checkfu/domain/Session"
import { DEFAULT_WORKSPACE_ID, SessionId, WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { SessionClient } from "../Session/SessionClient.ts"
import { decodeSessionExtendedContext } from "../Session/SessionSnapshotCodec.ts"
import type { SessionExtendedContext } from "../Session/SessionSnapshotCodec.ts"
import type { SessionMeta } from "../Session/SessionStore.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import { tenantAgentVersionToSnapshot } from "../Tenant/TenantResourceHelpers.ts"
import type { SentChannelMessage } from "../Workspace/ChannelMessageTool.ts"
import { makeWithFileLinks } from "./ChatFiles.ts"
import { conversationChannel, InboundChannels } from "./InboundChannels.ts"

const isSessionId = Schema.is(SessionId)
const isConversationId = Schema.is(ChannelConversationId)

const refused = (message: string): SentChannelMessage => ({ ok: false, message })

/**
 * Whether a session may hold what one person brought: their conversation, the vault their accounts are
 * saved in, their own key, or a fork of such a session. An automation's vaults are its workspace's; no
 * record says whose the vaults of any other session are, so those count as one person's.
 */
const openedForOnePerson = (meta: SessionMeta, context: SessionExtendedContext) =>
	context.channel_conversation !== undefined ||
	context.connect_vault !== undefined ||
	context.created_by_member !== undefined ||
	(context.automation_run === undefined &&
		(meta.parentSessionId !== null ||
			context.vault_ids.length > 0 ||
			context.machine_credentials.length > 0 ||
			context.mcp_server_credentials.length > 0))

const mayTakeReplies = Effect.fnUntraced(function* (
	meta: SessionMeta,
	workspace: WorkspaceId,
	overrides: string,
) {
	const version = yield* (yield* TenantClient)
		.forTenant(workspace)
		.getAgentVersionV2(meta.agentId, meta.agentVersion)
	return (
		version !== null &&
		sessionToolConfiguration(
			tenantAgentVersionToSnapshot(version),
			decodeSessionOverrides(overrides),
		).tools.some(
			(tool) =>
				tool.type === "agent_toolset" &&
				(tool.configs ?? []).some(
					({ name, take_replies }) => name === "send_channel_message" && take_replies === true,
				),
		)
	)
})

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
		const context = decodeSessionExtendedContext(details.system_context_json)
		const own = context.channel_conversation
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
		if (takeReplies) {
			if (!(yield* mayTakeReplies(meta, WorkspaceId.make(workspace), details.overrides_json))) {
				return refused(
					"This agent may not take replies: take_replies is not set to true on send_channel_message in its agent_toolset. Nothing was sent. Send the message without take_replies.",
				)
			}
			if (openedForOnePerson(meta, context) || (yield* stub.getTurnActor(turn)) !== null) {
				return refused(
					"This session may speak for one person or hold their conversation or credentials, so it cannot take replies from others. Nothing was sent. Send the message without take_replies.",
				)
			}
		}
		const channel = conversationChannel(target)
		const origin =
			files.length === 0 ? null : yield* channels.apiOrigin(channel, WorkspaceId.make(workspace))
		if (files.length > 0 && origin === null) {
			return refused(
				"This channel cannot link to files yet: it was set up before it could. Any update to the channel turns it on. The message was not sent.",
			)
		}
		const linked = yield* (yield* makeWithFileLinks)(
			WorkspaceId.make(workspace),
			origin ?? undefined,
			text,
			files,
			sessionId,
		)
		const sent = yield* channels
			.send(
				channel,
				WorkspaceId.make(workspace),
				target,
				linked,
				meta.agentId,
				takeReplies ? sessionId : null,
			)
			.pipe(
				// The channel's answer was lost, which says nothing about whether it posted.
				Effect.catchDefect((defect) =>
					Effect.as(Effect.logError("A channel did not answer a send", defect), {
						status: "uncertain" as const,
					}),
				),
			)
		switch (sent.status) {
			case "sent":
				return {
					ok: true,
					id: sent.id,
					conversation_id: sent.conversationId,
					takes_replies: sent.takesReplies,
				} satisfies SentChannelMessage
			case "no_thread":
				return refused(
					"This channel's platform does not start a thread of its own for a message, so its replies cannot come to this session. Nothing was sent. Send the message without take_replies.",
				)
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
			case "uncertain":
				return refused(
					"The channel did not answer, so the message may have been posted. Do not send it again without looking at the channel first.",
				)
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
