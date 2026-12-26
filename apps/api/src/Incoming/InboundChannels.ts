import { AgentId } from "@checkfu/domain/Agent"
import { EnvironmentId } from "@checkfu/domain/Environment"
import { NO_MCP_SERVER_CREDENTIALS } from "@checkfu/domain/Mcp"
import { encodeResourceMetadata } from "@checkfu/domain/ResourceMetadata"
import { MAX_MESSAGE_TEXT_LENGTH, SessionId, toolConfirmationId } from "@checkfu/domain/Session"
import { WebhookEvents } from "@checkfu/domain/Webhook"
import type { MessageImage } from "@checkfu/domain/Session"
import {
	channelActionLimits,
	channelActionRequest,
	channelActionUpdateRequest,
	channelResourceLifecycle,
	channelResourceRequests,
	channelResourceSubscriptionDestinations,
	channelResourceSubscriptionLifetime,
	channelReplyRequest,
	channelResourceValidation,
	createChannelResourceSubscription,
	formMessageTransport,
	prepareFormMessageLookup,
	readChannelAction,
	readChannelActionUpdate,
	readChannelReply,
	receiveChannelDeliveries,
	splitText,
} from "@checkfu/integrations/channel-messages"
import type {
	CatalogChannelSource,
	ChannelAction,
	ChannelActionLimits,
	ChannelActionMessage,
	ChannelAddress,
	ChannelResourceSubscriptionInput,
	ChannelDelivery,
	ChannelMessage,
} from "@checkfu/integrations/channel-messages"
import { credentialHeaders } from "@checkfu/integrations/api"
import {
	discordReplyRequest,
	isDiscordId,
	isDiscordPublicKey,
	receiveDiscordInteraction,
} from "@checkfu/integrations/channels"
import { webhookHandshake, webhookHeaders } from "@checkfu/integrations/webhooks"
import type { WebhookJwtOptions } from "@checkfu/integrations/webhooks"
import { parsePublicHttpsWebhookUrl } from "@checkfu/sdk/WebhookUrl"
import {
	CreateChannelIdentity,
	InboundChannel as InboundChannelSchema,
	MAX_CHANNEL_SENDER_VAULTS,
} from "@checkfu/sdk/Api"
import type {
	CreateInboundChannel,
	InboundChannel as InboundChannelResource,
	UpdateInboundChannel,
} from "@checkfu/sdk/Api"
import {
	MAX_MESSAGE_IMAGES,
	MAX_VAULT_DISPLAY_NAME_LENGTH,
	MachineCredentials,
	McpServerCredentials,
	VaultId,
	truncateText,
} from "@checkfu/sdk/Schemas"
import type { AutomationSessionInputs, WorkspaceId } from "@checkfu/sdk/Schemas"
import { canonicalJson } from "@checkfu/sdk/Security"
import * as Callback from "alchemy/Callback"
import type { RuntimeContext } from "alchemy/RuntimeContext"
import { ObjectHost, ObjectState, reportDefects } from "alchemy/Workers/ObjectHost"
import * as Clock from "effect/Clock"
import * as Config from "effect/Config"
import * as Context from "effect/Context"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Duration from "effect/Duration"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Base64 from "effect/encoding/Base64"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import * as Semaphore from "effect/Semaphore"
import * as Struct from "effect/Struct"
import { idempotentCommandId, idempotentId, randomId, sha256Json } from "../ResourceIds.ts"
import { queuedImagesTooLarge } from "../Session/ImageInputs.ts"
import { makeSessionInputs } from "../Session/SessionInputs.ts"
import { openCounted, unpinnedVersion } from "../Session/UnpinnedVersion.ts"
import { AuditStore, appendWorkspaceAudit } from "../Audit/AuditStore.ts"
import { publishVaultEvent } from "../Connection/VaultEvents.ts"
import type { ChannelDocumentRequest, ChannelImageRequest } from "../Connection/VaultChannelFile.ts"
import { placedObjectCalls } from "../Placement.ts"
import { approvalSummary } from "../Session/ApprovalSummary.ts"
import { SessionClient } from "../Session/SessionClient.ts"
import type { SessionToolConfirmationRecord } from "../Session/SessionRuntimeStore.ts"
import { SessionRunner } from "../Session/SessionRunner.ts"
import { interruptedByUser } from "../Session/SessionRunStatus.ts"
import type { SessionEventPage, SessionEventRow } from "../Session/SessionStore.ts"
import { SessionVersionMover } from "../Session/SessionVersionMover.ts"
import { TenantClient, readFiles } from "../Tenant/TenantClient.ts"
import { newWebhookSecretSalt, WEBHOOK_SECRET_PREFIX } from "../Webhooks/WebhookSigning.ts"
import {
	catalogChannel,
	channelReadsIdentity,
	channelRegistration,
	channelRequiresVerificationToken,
	customChannel,
	pendingHandshake,
	signedDirectChannel,
	sharedChannelDelivery,
	tokenChannel,
} from "./CatalogChannels.ts"
import {
	ALREADY_LINKED_TEXT,
	DEFAULT_PAIRING_SECONDS,
	LINKED_TEXT,
	makePairingCode,
	MAX_LIVE_PAIRING_CODES,
	mayTryPairing,
	pairingCodesIn,
	pausedText,
	shouldTellPaused,
	shownPairingCode,
	triesAt,
	typedPairingCode,
	vouchesForSender,
} from "./ChannelPairing.ts"
import type { PairingOffer, PairingReply, PairingTries } from "./ChannelPairing.ts"
import {
	discordActionRequest,
	discordActionUpdateRequest,
	discordApplicationRequest,
	discordDeferred,
	discordMaxReplyCharacters,
	discordMessageRequest,
	discordPong,
	discordRefusal,
	discordTokenUsable,
	readDiscordApplication,
	readDiscordInteraction,
} from "./DiscordChannel.ts"
import {
	channelImage,
	channelDocuments,
	makeInboundChannelImages,
	unreadAttachment,
	undeliveredAttachments,
} from "./InboundChannelImages.ts"
import { channelSendFailure, InboundChannelVault } from "./InboundChannelVault.ts"
import type { ChannelSendOutcome } from "./InboundChannelVault.ts"
import { InboundSecrets } from "./InboundSecrets.ts"
import { InboundSubscription } from "./InboundSubscription.ts"
import { ChannelNetwork, INBOUND_REGISTRATION_ORIGIN_ENV, MAX_INBOUND_BYTES } from "./Inbound.ts"
import { canActivateResourceRegistration } from "./ResourceChannelRegistration.ts"
import type { ResourceRegistrationAttempt } from "./ResourceChannelRegistration.ts"
import {
	fetchKeySet,
	fetchWithoutRedirect,
	tokenGrant,
	tokenKeyId,
	tokenRequest,
} from "./TokenChannels.ts"
import type { KeySet, TokenGrant } from "./TokenChannels.ts"
import { readBearer } from "../Connection/TokenResponse.ts"
import type { Bearer } from "../Connection/TokenResponse.ts"
import { slackMentionAdmission } from "./SlackMention.ts"

/** A channel as its object stores it: one without agent_updates leaves open conversations on their agent version. */
export type ChannelRecord = Omit<
	InboundChannelResource,
	"agent_updates" | "refused_agent_update"
> & {
	readonly agent_updates?: InboundChannelResource["agent_updates"]
	readonly refused_agent_update?: Omit<
		NonNullable<InboundChannelResource["refused_agent_update"]>,
		"refused_at"
	> & { readonly refused_at: number }
}
type PendingInput = Omit<
	CreateInboundChannel,
	"signing_secret" | "verification_token" | "reply_signing_secret" | "credential"
> & {
	readonly connect_origin?: string
}
type ChannelInput = PendingInput & {
	readonly credential: NonNullable<CreateInboundChannel["credential"]>
	/** The server made the signing secret, so the vendor must be told it or the channel reads it. */
	readonly generated_secret?: true
	/** A finished pending channel binds the application of its first verified delivery. */
	readonly learns_application?: true
}
/** A bound channel always knows the bot its credential answers for. */
type BoundChannel = ChannelRecord & { readonly bot_user_id: string }
/** Why creating or finishing a channel was refused. */
export type ChannelCreateRefusal =
	| "invalid_credential"
	| "invalid_coordinates"
	| "invalid_form_coordinates"
	| "invalid_resource_coordinates"
	| "invalid_custom_options"
	| "invalid_verification_token"
	| "invalid_reply_signing_secret"
	| "invalid_settings"
	| "invalid_public_key"
	| "unsupported_channel"
	| "registration_unavailable"
type CreateChannelResult = BoundChannel | ChannelCreateRefusal | null
/** What a create with an Idempotency-Key answers when the key already made or lost its channel. */
type KeyedCreate = ChannelRecord | "reused_key" | "deleted"
/** What finishing a pending channel takes from update, with its signing secret opened. */
type ChannelPatch = Omit<UpdateInboundChannel, "signing_secret"> & {
	readonly signing_secret?: string
	readonly api_origin?: string
}
export type ChannelReply =
	| {
			readonly status: number
			readonly body: { readonly status: "accepted" | "ignored" } | { readonly error: string }
	  }
	| {
			readonly status: number
			readonly text: string
			readonly headers: Readonly<Record<string, string>>
	  }

interface Service {
	readonly create: (
		id: string,
		input: ChannelInput,
		secret: string,
		workspace: WorkspaceId,
		verificationToken?: string,
		resourceNonce?: string,
		replySigningSecret?: string,
		connectOrigin?: string,
		request?: string,
	) => Effect.Effect<CreateChannelResult | KeyedCreate>
	/** Creates a channel without its credential; it waits for update to finish it. */
	readonly createPending: (
		id: string,
		input: PendingInput,
		workspace: WorkspaceId,
		connectOrigin?: string,
		request?: string,
	) => Effect.Effect<KeyedCreate | null>
	readonly receiveResource: (
		id: string,
		url: string,
		bytes: Uint8Array,
	) => Effect.Effect<ChannelReply>
	readonly get: (id: string, workspace: WorkspaceId) => Effect.Effect<ChannelRecord | null>
	readonly update: (
		id: string,
		workspace: WorkspaceId,
		patch: ChannelPatch,
	) => Effect.Effect<ChannelUpdate>
	readonly events: (
		id: string,
		workspace: WorkspaceId,
		before: string | undefined,
		limit: number,
	) => Effect.Effect<ChannelEventPage | null>
	/** Opens a session as a new conversation of the channel would, bound to no conversation. */
	readonly openTest: (
		id: string,
		workspace: WorkspaceId,
	) => Effect.Effect<SessionId | "unavailable" | "pending" | null>
	readonly list: (
		workspace: WorkspaceId,
		after: string | undefined,
		limit: number,
	) => Effect.Effect<ChannelPage>
	readonly revoke: (id: string, workspace: WorkspaceId) => Effect.Effect<boolean>
	/**
	 * Erases up to `limit` channels of a workspace being deleted, revoked ones too, and answers how many it found.
	 * From the first call on the workspace takes no new channel.
	 */
	readonly erasePage: (workspace: WorkspaceId, limit: number) => Effect.Effect<number>
	/** The first channel of the workspace that replies with the credential, or with any of the vault when it names none. */
	readonly replyingWith: (
		workspace: WorkspaceId,
		reference: { readonly vault_id: string; readonly credential_id?: string },
	) => Effect.Effect<string | null>
	readonly challenge: (id: string, query: string) => Effect.Effect<ChannelReply>
	readonly customVerificationHeaders: (id: string) => Effect.Effect<ReadonlyArray<string>>
	readonly receive: (
		id: string,
		headers: Readonly<Record<string, string>>,
		bytes: Uint8Array,
	) => Effect.Effect<ChannelReply>
	readonly conversations: (
		id: string,
		workspace: WorkspaceId,
		after: string | undefined,
		limit: number,
		sender: string | undefined,
	) => Effect.Effect<ConversationPage | null>
	readonly createIdentity: (
		id: string,
		workspace: WorkspaceId,
		sender: string,
		vaultIds: ReadonlyArray<VaultId>,
	) => Effect.Effect<ChannelIdentity | "conflict" | { readonly inactive_vault: string } | null>
	/** A code that links the sender who types it, or why the channel offers none. */
	readonly createPairingCode: (
		id: string,
		workspace: WorkspaceId,
		vaultIds: ReadonlyArray<VaultId>,
		createdBy: string,
		expiresInSeconds: number | undefined,
	) => Effect.Effect<CreatedPairingCode>
	readonly identities: (
		id: string,
		workspace: WorkspaceId,
		after: string | undefined,
		limit: number,
	) => Effect.Effect<IdentityPage | null>
	readonly identity: (
		id: string,
		workspace: WorkspaceId,
		identityId: string,
	) => Effect.Effect<ChannelIdentity | null>
	readonly deleteIdentity: (
		id: string,
		workspace: WorkspaceId,
		identityId: string,
	) => Effect.Effect<boolean>
	readonly send: (
		id: string,
		workspace: WorkspaceId,
		conversationId: string,
		text: string,
		agentId: string | null,
		/** The session the message's replies go to, in a thread the message starts. */
		takeFor: SessionId | null,
	) => Effect.Effect<ChannelSend>
	/** The public origin links to this deployment open under, or null when no request has shown it. */
	readonly apiOrigin: (id: string, workspace: WorkspaceId) => Effect.Effect<string | null>
	/** Where the channel's connect links open, or null when the conversation may not be handed one. */
	readonly connectOrigin: (
		id: string,
		workspace: WorkspaceId,
		conversationId: string,
	) => Effect.Effect<string | null>
}

/** How long a channel created without its credential waits to be finished before it is deleted. */
export const PendingChannelWindow = Context.Reference<Duration.Duration>(
	"@checkfu/api/Incoming/PendingChannelWindow",
	{ defaultValue: () => Duration.hours(24) },
)

export const InboundChannels = Context.Reference<Service | null>(
	"@checkfu/api/Incoming/InboundChannels",
	{
		defaultValue: () => null,
	},
)

interface ResourceSubscriptionReceipt {
	readonly id: string
	readonly expiresAt: string
}

interface ResourceRenewal {
	readonly nowMs: number
	readonly expiresAt: string
}

interface ManagedResourceRegistration extends ResourceRegistrationAttempt {
	readonly callbacks: Pick<ChannelResourceSubscriptionInput, "callback" | "lifecycleCallback">
	readonly config: NonNullable<ChannelInput["resource_subscription"]>
	readonly receipt?: ResourceSubscriptionReceipt
	readonly renewal?: ResourceRenewal
	readonly renewedAt?: number
}

interface ResourceScope {
	readonly binding: Pick<Binding, "workspaceId" | "credential" | "authorization" | "sealed">
	readonly channel: Pick<BoundChannel, "id" | "type" | "bot_user_id">
	readonly registration: ManagedResourceRegistration
}

interface ResourceCleanup extends ResourceScope {
	readonly receipt: ResourceSubscriptionReceipt
}

interface ResourceCreation extends ResourceScope {
	readonly plan: ResourceRenewal
}

interface Binding {
	readonly channel: BoundChannel
	readonly workspaceId: WorkspaceId
	readonly credential: ChannelInput["credential"]
	readonly authorization: string
	readonly sealed: string
	readonly resource?: ManagedResourceRegistration
	readonly sealedVerificationToken?: string
	readonly sealedReplySigningSecret?: string
	readonly customOptions?: NonNullable<ChannelInput["options"]>
	readonly sessionInputs: AutomationSessionInputs
	readonly connectOrigin?: string
	/** The public origin the channel was created or last updated through. */
	readonly apiOrigin?: string
}

interface DeliveryJob {
	readonly deliveryId: string
	readonly position: number
	readonly thread: string
	readonly text: string
	readonly receivedAt: number
	readonly file?: ChannelImageRequest
	readonly image?: MessageImage | null
	/** Says why `file` is not delivered, when `image` is null for that. */
	readonly imageLine?: string
	readonly documents?: ReadonlyArray<ChannelDocumentRequest>
	/** One line for each of `documents`, kept once they are mounted so a retry sends the same text. */
	readonly documentLines?: ReadonlyArray<string>
	/** When an attachment first could not be read for now. */
	readonly unreadSince?: number
	/** A defect while an attachment was prepared is in the log, which later tries do not repeat. */
	readonly defectLogged?: true
	readonly address?: ChannelAddress
	readonly kind?: "direct" | "shared"
	readonly sender?: string
	readonly messageId?: string
}

interface ResourceDeliveryJob {
	readonly resourceId: string
	readonly subscriptionId: string
	readonly receivedAt: number
}

interface Conversation {
	readonly id: string
	readonly thread: string
	readonly kind: "direct" | "shared"
	readonly session: SessionId
	readonly lastActivityAt: number
	readonly address?: ChannelAddress
	readonly sender?: string
}

/** One step of a delivery through the channel. It never holds message content. */
interface ChannelEvent {
	readonly id: string
	readonly outcome: "received" | "deduplicated" | "ignored" | "replied" | "failed"
	readonly paired?: true
	readonly at: number
	readonly reason?: DeliveryFailure | "queue_full" | "sender_not_admitted" | "not_covered"
	readonly conversation_id?: string
	readonly sender?: string
	readonly session_id?: string
}

interface ChannelEventPage {
	readonly data: ReadonlyArray<ChannelEvent>
	readonly next: string | null
}

/** A channel created without its credential, until update finishes it or it expires. */
interface PendingChannel {
	readonly channel: ChannelRecord
	readonly workspaceId: WorkspaceId
	readonly input: PendingInput
	readonly expiresAt: number
}

type ChannelUpdate =
	| ChannelRecord
	| "invalid_target"
	| "invalid_senders"
	| "invalid_finish"
	| "not_pending"
	| { readonly refused: ChannelCreateRefusal; readonly type: string }
	| null

interface ConversationPage {
	readonly data: ReadonlyArray<{
		readonly id: string
		readonly kind: "direct" | "shared"
		readonly session_id: string
		readonly last_activity_at: number
		readonly sender?: string
		readonly space?: string
	}>
	readonly next: string | null
}

/** A sender linked to the vaults their direct conversations open sessions with. */
export interface ChannelIdentity {
	readonly id: string
	readonly sender: string
	readonly vaultIds: ReadonlyArray<VaultId>
	readonly createdAt: number
	/** Set until the vault the channel is creating for the sender exists. */
	readonly creating?: true
}

interface ChannelPage {
	readonly data: ReadonlyArray<ChannelRecord>
	readonly next: string | null
}

type CreatedPairingCode =
	| { readonly code: string; readonly expiresAt: number }
	| { readonly inactive_vault: string }
	| "unvouched"
	| "sender_vaults"
	| "too_many"
	| null

interface IdentityPage {
	readonly data: ReadonlyArray<ChannelIdentity>
	readonly next: string | null
}

type ChannelSend =
	| {
			readonly status: "sent"
			readonly id: string
			readonly conversationId: string
			readonly createdAt: number
			/** Whether the message started a thread whose replies go to the session that sent it. */
			readonly takesReplies: boolean
	  }
	| { readonly status: "rate_limited"; readonly retryAt: number }
	| { readonly status: "too_long"; readonly limit: number }
	| {
			/** `uncertain` had no answer, so the message may have been posted. */
			readonly status:
				| "not_found"
				| "unrelated"
				| "unavailable"
				| "refused"
				| "uncertain"
				| "no_thread"
	  }

interface SendWindow {
	readonly start: number
	readonly count: number
}

interface ReplyJob {
	readonly session: SessionId
	readonly thread: string
	readonly turn: number
	readonly receivedAt: number
	readonly state: "pending" | "sending" | "sent" | "failed" | "uncertain"
	readonly address?: ChannelAddress
	/** The part of a long reply to send next. */
	readonly part?: number
	/** How many times the vendor has put that part off. */
	readonly attempts?: number
	/** The inbound message that started the turn. */
	readonly messageId?: string
	/** The tool calls the conversation was asked about, or is to be by one of `requests`. */
	readonly asked?: ReadonlyArray<string>
	/** The approval requests that are not sent yet, in order. */
	readonly requests?: ReadonlyArray<ApprovalRequest>
	/** The earlier reply of the conversation that is still being sent, which this one waits for. */
	readonly behind?: string
	/** When a press last let the turn go on, so its end is looked for quickly again. */
	readonly resumedAt?: number
}

/**
 * A message the channel sent into a turn, with what a reply to it needs. It is kept under its turn until that
 * turn's reply is read: a turn that ended without reading the message has by then moved it to a later turn.
 */
interface SentMessage {
	/** Its place in the session's events, which a move to another turn does not change. */
	readonly seq: number
	readonly receivedAt: number
	readonly address?: ChannelAddress
	readonly messageId?: string
}
const sentPrefix = (session: SessionId, turn: number) => `sent:${session}:${turn}:`

/** A message its session took: the wait for its turn's reply, and the message to keep under that turn. */
interface Admitted {
	readonly wait: ReplyJob
	readonly id: string
	readonly sent: SentMessage
}

/** A message that asks a person to approve calls, until the vendor has taken it. */
interface ApprovalRequest {
	/** The one call its buttons answer, or every call a text names. */
	readonly calls: ReadonlyArray<string>
	/** The token of its buttons, the same in every try, so those of a try that did arrive work too. */
	readonly token?: string
	/** The vendor refused its buttons, so it goes as text. */
	readonly text?: true
	/** How many times the vendor has put it off. */
	readonly attempts: number
	/** When to send it next. */
	readonly at: number
	/** Set during the send, whose receipt can be lost. */
	readonly sending?: true
}

/** Approve and Deny buttons sent for one tool call that waits on approval. */
interface ApprovalPrompt {
	readonly session: SessionId
	readonly turn: number
	readonly toolUseId: string
	readonly thread: string
	readonly receivedAt: number
	readonly address?: ChannelAddress
	/** What the message says about the answer a press gave. */
	readonly decision?: string
}

/** A press of one of those buttons, answered after the vendor has its acknowledgement. */
interface PressJob {
	readonly token: string
	readonly allow: boolean
	readonly address: ChannelAddress
	readonly message: string | null
	readonly receivedAt: number
}

const BINDING = "binding"
const KEYS = "keys"
const KEYS_REFETCHED = "keys-refetched"
const KEY_REFETCH_MS = 5 * 60 * 1000
const REVOKED = "revoked"
/** Set once the channel is erased with its workspace: the object stores nothing more. */
const ERASED = "erased"
const ERASE_BATCH = 128
const SETUP = "setup"
/** The request that made the channel, when it came with an Idempotency-Key. */
const REQUEST = "request"
const PENDING = "pending"
const RESOURCE_PENDING = "resource-pending"
const RESOURCE_RENEWAL = "resource-renewal"
const RESOURCE_RENEWAL_DEDUP_MS = 60_000
const RESOURCE_RECOVERY_INTERVAL_MS = 15_000
const resourceCreationKey = (nonce: string) => `resource-creation:${nonce}`
const resourceCleanupKey = (subscriptionId: string) => `resource-cleanup:${subscriptionId}`
/** The most messages waiting for a session, in the channel and in one conversation. Past it a delivery is refused, and not every platform sends it again. */
const MAX_PENDING = 128
const MAX_THREAD_PENDING = 32
const MAX_RESOURCE_PENDING = 32
/** How long a message waits for each one ahead of it before it looks at its queue again. */
const QUEUE_POLL_MS = 2000
interface ThreadQueue {
	readonly head: number
	readonly tail: number
}
const queueKey = (thread: string) => `queue:${thread}`
const RESOURCE_SETUP_WINDOW_MS = 5 * 60 * 1000
const RESOURCE_MESSAGE_MAX_AGE_MS = 10 * 60 * 1000
/** How long a message waits for its session to take it. */
const ADMIT_MS = 10 * 60 * 1000
/** How long after its arrival a message waits for an attachment that cannot be read for now. The messages behind it wait too, so the time is not counted from its turn; one whose turn comes later still gets a second try, unless the first was slow. */
const ATTACHMENT_MS = 2 * 60 * 1000
const SLOW_READ_MS = 5000
/** A message this close to its own limit waits for no attachment, so that at least its text arrives. */
const ADMIT_MARGIN_MS = 60 * 1000
const LATE_ATTACHMENT = "It could not be prepared in time."
/** How long a turn may take, waits for approval included, before its reply is dropped. */
const REPLY_MS = 24 * 60 * 60 * 1000
const QUICK_REPLY_MS = 10 * 60 * 1000
const MAX_REPLY_POLL_MS = 5 * 60 * 1000
/** How long until a running turn is looked at again: 2 seconds at first, then 30 seconds growing to 5 minutes. */
const replyPollMs = (waitedMs: number) =>
	waitedMs < QUICK_REPLY_MS ? 2000 : Math.min(MAX_REPLY_POLL_MS, Math.round(waitedMs / 20))
/** Why a message from the chat was dropped or a reply to it was not sent, as the webhook event names it. */
type DeliveryFailure =
	| "reply_refused"
	| "reply_throttled"
	| "reply_unavailable"
	| "reply_unconfirmed"
	| "credential_unavailable"
	| "message_expired"
	| "message_too_long"
	| "session_unavailable"
	| "agent_archived"
	| "workspace_paused"
	| "turn_failed"
const REPLY_FAILURES = {
	refused: "reply_refused",
	throttled: "reply_throttled",
	unavailable: "reply_unavailable",
	uncertain: "reply_unconfirmed",
	credential: "credential_unavailable",
} as const satisfies Record<Exclude<ChannelSendOutcome["status"], "sent">, DeliveryFailure>
const MAX_REPLY_PARTS = 10
const REFUSAL_REPLY = "I can't help with that request."
const STOPPED_REPLY = "I stopped before I could finish that request. You can ask again."
const MAX_ASKED = 64
const MAX_PROMPTS = 5
const PRESS_MS = 10 * 60 * 1000
const APPROVE = "y"
const DENY = "n"
const PROMPT_TOKEN = "a"
/** A call waiting on a person, as the session lists it. */
type ApprovalAsk = Pick<
	SessionToolConfirmationRecord,
	"tool_use_id" | "tool_name" | "server_name" | "input_json"
>
const decodeInput = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))
const inputOf = (json: string): Schema.Json => Option.getOrNull(decodeInput(json))
/** A message ends a waiting turn, so a typed answer cancels the calls it means to approve. */
const TYPED_ANSWER_CANCELS = 'A message to me here, even "yes", cancels this request.'
const summaryOf = (pending: ApprovalAsk) =>
	approvalSummary({
		name: pending.tool_name,
		server: pending.server_name,
		input: inputOf(pending.input_json),
	})
const actionPrompt = (pending: ApprovalAsk) => {
	const summary = summaryOf(pending)
	const asked = `I need approval to use ${pending.tool_name} before I can continue. ${TYPED_ANSWER_CANCELS}`
	return summary === null ? asked : `${asked}\n${summary}`
}
/** The request with its two buttons; null where the vendor's limits do not hold them. */
const approvalButtons = (
	pending: ApprovalAsk,
	token: string,
	{ maxActions, maxId, maxText }: ChannelActionLimits,
): ChannelActionMessage | null => {
	const actions = [
		{ id: `${APPROVE}:${token}`, label: "Approve", style: "primary" as const },
		{ id: `${DENY}:${token}`, label: "Deny", style: "danger" as const },
	]
	return actions.length <= maxActions && actions.every(({ id }) => utf8Bytes(id) <= maxId)
		? { text: truncateText(actionPrompt(pending), maxText), actions }
		: null
}
/** The characters MCP gives a tool's name. A server can send any others, and a platform may read those as markup. */
const TOOL_NAME = /^[A-Za-z0-9_./-]+$/u
/** What became of a request, as its message shows it afterwards. */
const answeredText = (tool: string, outcome: string) =>
	TOOL_NAME.test(tool) ? `Request to use ${tool}\n\n${outcome}` : outcome
const APPROVED_TEXT = "Approved."
const DENIED_TEXT = "Denied."
const ANSWERED_TEXT = "This request was already answered."
const UNANSWERED_TEXT = "This request ended before anyone answered it. The call did not run."
const EXPIRED_TEXT =
	"This request expired: nobody answered it here within 24 hours. Someone with access to this workspace can still approve or deny it."
const CLOSED_TEXT = "This request can no longer be answered."
/** How long a press of old buttons can still be told what became of the request. */
const PROMPT_MS = 7 * REPLY_MS
const promptKey = (token: string) => `approval:${token}`
const pressKey = (id: string) => `press:${id}`
const readActionId = (id: string) => {
	const parts = id.split(":")
	const [decision, token] = parts
	return parts.length === 2 &&
		(decision === APPROVE || decision === DENY) &&
		token !== undefined &&
		token.startsWith(`${PROMPT_TOKEN}_`) &&
		token.length === PROMPT_TOKEN.length + 25
		? { allow: decision === APPROVE, token }
		: null
}
const pressAddress = ({ space, thread, route, base }: ChannelAction): ChannelAddress => ({
	space,
	thread,
	...(route === undefined ? {} : { route }),
	...(base === undefined ? {} : { base }),
})
const utf8Bytes = (value: string) => new TextEncoder().encode(value).byteLength
const approvalNotice = (tools: ReadonlyArray<string>, only?: ApprovalAsk) => {
	const notice = `I need approval to use ${[...new Set(tools)].slice(0, 5).join(", ")} before I can continue. Someone with access to this workspace can approve or deny it. ${TYPED_ANSWER_CANCELS}`
	const summary = only === undefined ? null : summaryOf(only)
	return summary === null ? notice : `${notice}\n${summary}`
}
/** With the doubling waits, about 18 minutes. */
const MAX_REPLY_ATTEMPTS = 10
const PROMPT_REPLY_ATTEMPTS = 5
const REPLY_BACKOFF_MS = 2000
const MAX_REPLY_BACKOFF_MS = 5 * 60_000
/**
 * The wait before a part the vendor put off is sent again. The vendor's own wait replaces a doubling
 * one at first, and later only lengthens it, so short ones do not use up every try in an outage.
 */
const replyWaitMs = (attempts: number, asked: number | undefined) => {
	const doubling = Math.min(MAX_REPLY_BACKOFF_MS, REPLY_BACKOFF_MS * 2 ** attempts)
	return attempts < PROMPT_REPLY_ATTEMPTS ? (asked ?? doubling) : Math.max(asked ?? 0, doubling)
}
const jobKey = (id: string) => `delivery:${id}`
const seenKey = (deliveryId: string) => `received:${deliveryId}`
const verificationTokenScope = (id: string) => `channel-verification:${id}`
const resourceKey = (id: string) => `resource-delivery:${id}`
const replySigningScope = (id: string) => `channel-reply-signing:${id}`
const discordTokenScope = (id: string) => `channel-discord-token:${id}`
const DISCORD_APPLICATION_LIMIT = 64 * 1024
const CONVERSATION = "conversation:"
const conversationKey = (id: string) => `${CONVERSATION}${id}`
const sendWindowKey = (id: string) => `send-window:${id}`
const takenKey = (id: string) => `taken:${id}`
const IDENTITY = "identity:"
const PAIRING_OFFER = "pairing-code:"
const PAIRING_TRIES = "pairing-tries"
const pairingReplyKey = (deliveryId: string) => `pairing-reply:${deliveryId}`
const EVENT = "event:"
const EVENT_COUNT = "event-count"
const EVENT_SEQUENCE = "event-sequence"
const EVENT_RETENTION_MS = 14 * 24 * 60 * 60 * 1000
const MAX_EVENTS = 1000
const EVENT_SWEEP = 8
/** What refused a version can be repaired outside the agent, so the same version is tried again after this time. */
const REFUSED_MOVE_RETRY_MS = 60 * 60 * 1000
// A workspace's channels are listed from one object of this class that holds only their IDs.
const ENROLLED = "enrolled:"
const enrolledKey = (id: string) => `${ENROLLED}${id}`
/** A revoked channel, kept in the directory so that its object is erased with the workspace. */
const RETIRED = "retired:"
const retiredKey = (id: string) => `${RETIRED}${id}`
/** Set in the directory of a workspace being deleted: it lists no further channel. */
const CLOSED = "closed"
const directoryOf = (workspace: WorkspaceId) => `directory:${workspace}`
const LIST_READS = 6
const LIST_PAGE = 100
const identityKey = (id: string) => `${IDENTITY}${id}`
const SENDER_SCAN = 256
const SENDER_VAULTS = "sender-vaults"
// Five messages a minute per conversation stops a runaway loop and leaves room for a real report.
const SEND_WINDOW_MS = 60_000
const SEND_WINDOW_LIMIT = 5

/** The inbound channel a conversation ID was issued under. */
export const conversationChannel = (conversationId: string) => `inc_${conversationId.slice(4, 28)}`

const conversationIdOf = (digest: Digest.Digest["Service"], channelId: string, thread: string) =>
	Effect.map(
		sha256Json(digest, ["channel-conversation", channelId, thread]),
		(hash) => `chc_${channelId.slice(4)}${hash.slice(0, 24)}`,
	)

const identityIdOf = (digest: Digest.Digest["Service"], channelId: string, sender: string) =>
	Effect.map(
		sha256Json(digest, ["channel-identity", channelId, sender]),
		(hash) => `chi_${channelId.slice(4)}${hash.slice(0, 24)}`,
	)

// The channel's ID in the digest keeps one channel's code from being looked up on another.
const pairingOfferKey = (digest: Digest.Digest["Service"], channelId: string, code: string) =>
	Effect.map(
		sha256Json(digest, ["channel-pairing", channelId, code]),
		(hash) => `${PAIRING_OFFER}${hash}`,
	)

const isSender = Schema.is(CreateChannelIdentity.fields.sender)
const senderOf = (sender: string | undefined) =>
	sender !== undefined && isSender(sender) ? { sender } : {}

function canonicalStandardKey(secret: string): string | null {
	if (!secret.startsWith(WEBHOOK_SECRET_PREFIX)) {
		return null
	}
	const decoded = Base64.decode(secret.slice(WEBHOOK_SECRET_PREFIX.length))
	return Result.isSuccess(decoded) &&
		decoded.success.byteLength >= 24 &&
		decoded.success.byteLength <= 64
		? Base64.encode(decoded.success)
		: null
}

const replyKey = (session: SessionId, turn: number | "") => `reply:${session}:${turn}`
const missing: ChannelReply = { status: 404, body: { error: "Incoming channel not found." } }
const unauthorized: ChannelReply = { status: 401, body: { error: "Invalid or expired signature." } }
const accepted: ChannelReply = { status: 200, body: { status: "accepted" } }
const resourceAccepted: ChannelReply = { status: 202, body: { status: "accepted" } }
const resourceUnavailable: ChannelReply = {
	status: 503,
	body: { error: "Resource delivery is temporarily unavailable." },
}
const ignored: ChannelReply = { status: 200, body: { status: "ignored" } }
const keysUnavailable: ChannelReply = {
	status: 503,
	body: { error: "The vendor's signing keys are temporarily unavailable." },
}
const isBotUser = Schema.is(InboundChannelSchema.fields.bot_user_id)
const isTeam = Schema.is(InboundChannelSchema.fields.team_id)
const isApplication = Schema.is(InboundChannelSchema.fields.application_id)
const pendingRefused: ChannelReply = {
	status: 409,
	body: { error: "The channel is pending. Finish it with its credential and signing secret." },
}

function formAddress(channel: Pick<ChannelRecord, "identity_id" | "recipient">) {
	return channel.identity_id === undefined || channel.recipient === undefined
		? null
		: { account: channel.identity_id, recipient: channel.recipient }
}

const resourceExpiry = (
	lifetime: { readonly minSeconds: number; readonly maxSeconds: number },
	now: number,
) => {
	const seconds = Math.max(lifetime.minSeconds, Math.min(86_400, lifetime.maxSeconds))
	return DateTime.formatIso(DateTime.makeUnsafe(now + seconds * 1000))
}

const channelSessions = (
	input: ChannelInput,
): Pick<Binding, "sessionInputs" | "connectOrigin" | "apiOrigin"> => ({
	sessionInputs: {
		resources: input.resources ?? [],
		custom_tools: "refuse",
		approvals: "refuse",
		vault_ids: input.vault_ids ?? [],
		mcp_server_credentials: input.mcp_server_credentials ?? [],
		machine_credentials: [],
	},
	...(input.connection_requests === undefined || input.connect_origin === undefined
		? {}
		: { connectOrigin: input.connect_origin }),
	...(input.connect_origin === undefined ? {} : { apiOrigin: input.connect_origin }),
})

const channelSource = (binding: Binding) =>
	binding.customOptions === undefined
		? binding.channel.type
		: customChannel(binding.customOptions)?.source

const boundedId = (value: string) => value.length > 0 && value.length <= 512

/** What update can change on a bound channel, beside its target. */
type ChannelPolicy = Pick<
	ChannelInput,
	"senders" | "sender_vaults" | "connection_requests" | "agent_updates"
>

const channelPolicy = ({
	senders,
	sender_vaults,
	connection_requests,
	agent_updates,
}: ChannelPolicy) => ({
	...(senders === undefined ? {} : { senders }),
	...(sender_vaults === undefined ? {} : { sender_vaults }),
	...(connection_requests === undefined ? {} : { connection_requests }),
	...(agent_updates === undefined ? {} : { agent_updates }),
})

/** The channel's policy after a change; null when its settings for senders exclude each other. */
const changedPolicy = (current: ChannelPolicy, patch: ChannelPatch) => {
	const senders = patch.senders ?? current.senders
	const updates = patch.agent_updates ?? current.agent_updates
	const vaults = patch.sender_vaults === undefined ? current.sender_vaults : patch.sender_vaults
	const requests =
		patch.connection_requests === undefined
			? current.connection_requests
			: patch.connection_requests
	return vaults && senders?.type === "linked"
		? null
		: channelPolicy({
				...(senders === undefined ? {} : { senders }),
				...(vaults ? { sender_vaults: vaults } : {}),
				...(requests ? { connection_requests: requests } : {}),
				...(updates === undefined ? {} : { agent_updates: updates }),
			})
}

const withoutPolicy = <A extends ChannelPolicy>(of: A) =>
	Struct.omit(of, ["senders", "sender_vaults", "connection_requests", "agent_updates"])

function deliveryRoute(
	channel: BoundChannel,
	source: CatalogChannelSource,
	event: ChannelDelivery,
	message: ChannelMessage,
): {
	readonly deliveryId: string
	readonly thread: string
	readonly retrySeconds?: number
	readonly address: ChannelAddress
} | null {
	const tokenSurface = typeof source === "string" ? catalogChannel(source)?.surface : undefined
	if (
		typeof source === "string" &&
		tokenSurface !== undefined &&
		tokenChannel(source) !== undefined
	) {
		const { route, base, space, thread } = message
		return event.proof !== "jwt" ||
			event.account !== undefined ||
			event.admission !== undefined ||
			(tokenSurface.route === undefined ? route !== undefined : route !== channel.space) ||
			(tokenSurface.base === undefined) !== (base === undefined) ||
			!boundedId(message.id) ||
			!boundedId(space) ||
			(thread !== null && !boundedId(thread))
			? null
			: {
					deliveryId: message.id,
					thread: space,
					address: {
						space,
						thread,
						...(route === undefined ? {} : { route }),
						...(base === undefined ? {} : { base }),
					},
				}
	}
	const surface = typeof source === "string" ? catalogChannel(source)?.surface : undefined
	if (surface?.shared_conversation !== undefined && channel.identity_id !== undefined) {
		const shared = sharedChannelDelivery(channel, event, message)
		return shared === null
			? null
			: {
					...shared,
					address: { space: shared.thread, thread: null, route: channel.identity_id },
				}
	}
	if (channel.identity_id !== undefined) {
		const signed = surface?.signed_conversation
		const single = signed?.request !== undefined
		const proof =
			typeof source === "string" && signed === undefined
				? (surface?.private_conversation_check?.proof ?? "shared_token")
				: "signature"
		if (
			event.proof !== proof ||
			(proof === "signature" && (single ? message.space : event.account) !== channel.identity_id) ||
			message.kind !== "direct" ||
			message.thread !== null ||
			!boundedId(message.space) ||
			(signed === undefined
				? !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u.test(message.id)
				: (!single && message.sender !== message.space) || message.id.length > 512)
		) {
			return null
		}
		return {
			deliveryId: message.id,
			thread: message.space,
			address: {
				space: message.space,
				thread: null,
				...(signed === undefined ? {} : { route: channel.identity_id }),
			},
			...(signed === undefined ? {} : { retrySeconds: signed.retry_seconds }),
		}
	}
	const { admission } = event
	// A finished pending channel takes the application of its first verified delivery.
	return admission === undefined ||
		(channel.application_id === undefined
			? !isApplication(admission.appId)
			: admission.appId !== channel.application_id) ||
		admission.installation.team !== channel.team_id ||
		admission.installation.botUser !== channel.bot_user_id
		? null
		: {
				deliveryId: admission.deliveryId,
				thread: `${admission.reply.space}:${admission.reply.thread}`,
				address: admission.reply,
			}
}

const reschedule = <A>(
	callback: Callback.Callback<A>,
	id: string,
	payload: A,
	after: Duration.Input = "2 seconds",
) =>
	Effect.gen(function* () {
		const status = yield* callback.getStatus(id)
		yield* callback.schedule(id, {
			after,
			payload,
			progress: (status?.progress ?? 0) + 1,
		})
	})

const decodeMcpServerCredentialsJson = Schema.decodeUnknownOption(
	Schema.fromJsonString(McpServerCredentials),
)
const decodeMachineCredentialsJson = Schema.decodeUnknownOption(
	Schema.fromJsonString(MachineCredentials),
)
const UserMessagePayloadSchema = Schema.Struct({
	content: Schema.Array(Schema.Struct({ text: Schema.String })),
	images: Schema.optionalKey(Schema.Array(Schema.Struct({ file_id: Schema.String }))),
})
const decodeUserMessagePayload = Schema.decodeUnknownOption(
	Schema.fromJsonString(UserMessagePayloadSchema),
)
const AgentMessagePayloadSchema = Schema.Struct({
	content: Schema.Array(Schema.Struct({ text: Schema.String })),
})
const decodeAgentMessagePayload = Schema.decodeUnknownOption(
	Schema.fromJsonString(AgentMessagePayloadSchema),
)
const SessionStatusIdlePayloadSchema = Schema.Struct({
	stop_reason: Schema.optionalKey(Schema.Struct({ type: Schema.String })),
})
const decodeSessionStatusIdlePayload = Schema.decodeUnknownOption(
	Schema.fromJsonString(SessionStatusIdlePayloadSchema),
)

/** The list of a workspace's channels, which another object of the same class keeps. */
class ChannelDirectory extends Context.Service<
	ChannelDirectory,
	{
		/** False once the workspace is being deleted, when nothing may be made in it. */
		readonly enroll: (id: string, workspace: WorkspaceId) => Effect.Effect<boolean>
		readonly withdraw: (id: string, workspace: WorkspaceId, revoked: boolean) => Effect.Effect<void>
	}
>()("@checkfu/api/Incoming/ChannelDirectory") {}

const channelObject = Effect.gen(function* () {
	const directory = yield* ChannelDirectory
	const tenants = yield* TenantClient
	const sessionRunner = yield* SessionRunner
	const sessionClient = yield* SessionClient
	const inputs = yield* makeSessionInputs
	const vault = yield* InboundChannelVault
	const images = yield* makeInboundChannelImages
	const digest = yield* Digest.Digest
	const secrets = yield* InboundSecrets
	const random = yield* SecureRandom.SecureRandom
	const network = yield* ChannelNetwork
	const webhookEvents = Option.getOrUndefined(yield* Effect.serviceOption(WebhookEvents))
	const subscription = yield* InboundSubscription
	const pendingWindow = yield* PendingChannelWindow
	const auditStore = yield* AuditStore
	const mover = yield* SessionVersionMover

	/** The audit helpers look their services up when they run, and write nothing where one is missing. */
	const audited = <A, E>(effect: Effect.Effect<A, E>) =>
		effect.pipe(
			Effect.provideService(AuditStore, auditStore),
			Effect.provideService(TenantClient, tenants),
			Effect.provideService(Digest.Digest, digest),
			Effect.provideService(SecureRandom.SecureRandom, random),
		)

	/** Points the vendor's deliveries at the channel with the secret the server made for it. */
	const registerWebhook = Effect.fnUntraced(function* (
		id: string,
		type: string,
		scope: { readonly workspaceId: WorkspaceId; readonly credential: ChannelInput["credential"] },
		events: ReadonlyArray<string>,
		secret: string,
	) {
		if (subscription === null) {
			return { status: "failed", detail: "The deployment has no public API origin." } as const
		}
		const result = yield* subscription.operations.register(
			scope,
			type,
			{
				url: new URL(`/v1/incoming/${id}`, subscription.origin).href,
				events,
				secret,
				nowMs: yield* Clock.currentTimeMillis,
			},
			`channel:${id}:register`,
		)
		return result.status === "registered"
			? ({ status: "registered" } as const)
			: ({
					status: "failed",
					detail:
						result.status === "uncertain"
							? "The vendor did not confirm the webhook. Delete the channel and create it again."
							: "The credential could not register the webhook. Check its scope, then delete the channel and create it again.",
				} as const)
	})

	/** Best-effort and bounded: the channel is gone whatever the vendor answers. */
	const unregisterWebhook = (owned: Binding) =>
		subscription === null ||
		owned.channel.registration?.status !== "registered" ||
		channelRegistration(owned.channel.type)?.removable !== true
			? Effect.void
			: subscription.operations
					.remove(
						{ workspaceId: owned.workspaceId, credential: owned.credential },
						owned.channel.type,
						{ id: null },
						`channel:${owned.channel.id}:unregister`,
						owned.authorization,
					)
					.pipe(Effect.timeoutOption("10 seconds"), Effect.ignore)

	const target = Effect.fnUntraced(function* (
		input: Pick<ChannelInput, "agent_id" | "environment_id">,
		workspace: WorkspaceId,
	) {
		const tenant = tenants.forTenant(workspace)
		const agent = yield* tenant.getAgentV2(input.agent_id)
		if (agent === null || agent.workspace_id !== workspace || agent.status !== "active") {
			return null
		}
		const environment = yield* tenant.getEnvironmentV2(input.environment_id)
		if (
			environment === null ||
			environment.workspace_id !== workspace ||
			environment.status !== "active"
		) {
			return null
		}
		return agent
	})

	/** Gives `read` a session's events in order, page after page, until it returns true or none are left. */
	const readEvents = Effect.fnUntraced(function* (
		sessionId: SessionId,
		query: {
			readonly afterSeq?: number
			readonly turn?: number
			readonly types: ReadonlyArray<string>
		},
		read: (event: SessionEventRow) => boolean,
	) {
		const stub = sessionClient.forSession(sessionId)
		let afterSeq: number | null = query.afterSeq ?? 0
		while (afterSeq !== null) {
			const page: SessionEventPage = yield* stub.listEvents({ ...query, afterSeq, limit: 200 })
			if (page.data.some(read)) {
				return
			}
			afterSeq = page.hasMore ? page.nextAfterSeq : null
		}
	})

	const readPublishedTurnReply = (sessionId: SessionId, targetTurn: number) =>
		Effect.gen(function* () {
			let reply: { readonly text: string; readonly failed: boolean } | undefined
			let pendingReply: string | undefined
			let settled: "requires_action" | "stopped" | "silent" | undefined
			yield* readEvents(
				sessionId,
				{
					turn: targetTurn,
					types: [
						"agent.message",
						"session.status_running",
						"session.status_idle",
						"session.status_terminated",
					],
				},
				(event) => {
					// A session object on an earlier release ignores the turn filter.
					if (event.turn !== targetTurn) {
						return false
					}
					if (event.type === "agent.message") {
						const decoded = decodeAgentMessagePayload(event.payloadJson)
						if (Option.isSome(decoded)) {
							pendingReply = truncateText(
								decoded.value.content.map(({ text }) => text).join(""),
								MAX_MESSAGE_TEXT_LENGTH,
							)
						}
					} else if (event.type === "session.status_running") {
						settled = undefined
					} else if (event.type === "session.status_terminated") {
						settled = "stopped"
					} else if (event.type === "session.status_idle") {
						const decoded = decodeSessionStatusIdlePayload(event.payloadJson)
						const stopType = Option.isSome(decoded) ? decoded.value.stop_reason?.type : undefined
						if (stopType === "refusal") {
							reply = { text: REFUSAL_REPLY, failed: false }
							return true
						}
						if (stopType !== "requires_action" && pendingReply !== undefined) {
							// No stopped turn stores a text. The one of this limit is its notice, and a price can end a turn after its answer.
							reply = { text: pendingReply, failed: stopType === "tool_limit" }
							return true
						}
						settled =
							stopType === "requires_action"
								? "requires_action"
								: // A person who interrupts a turn expects no answer. A turn the runtime dropped gets one.
									stopType === "end_turn" ||
									  (stopType === "interrupted" && interruptedByUser(event.payloadJson))
									? "silent"
									: "stopped"
						pendingReply = undefined
					}
					return false
				},
			)
			if (reply !== undefined) {
				return { type: "reply", ...reply } as const
			}
			return settled === undefined
				? undefined
				: settled === "stopped"
					? ({ type: "reply", text: STOPPED_REPLY, failed: true } as const)
					: ({ type: settled } as const)
		})

	const pendingApprovals = (sessionId: SessionId, turn: number) =>
		Effect.map(sessionClient.forSession(sessionId).listPendingToolConfirmations(turn), (pending) =>
			pending.filter(({ kind }) => kind === "confirmation"),
		)

	const readSessionMessageState = (sessionId: SessionId, currentTurn: number, commandId: string) =>
		Effect.gen(function* () {
			let sent: Pick<SessionEventRow, "seq" | "turn"> | undefined
			const unsentTexts: Array<string> = []
			const unsentImages: Array<{ readonly file_id: string }> = []
			yield* readEvents(sessionId, { types: ["user.message"] }, (event) => {
				if (event.eventId === commandId) {
					sent = { seq: event.seq, turn: event.turn }
				}
				if (event.type === "user.message" && event.turn > currentTurn) {
					const decoded = decodeUserMessagePayload(event.payloadJson)
					if (Option.isSome(decoded)) {
						unsentTexts.push(decoded.value.content.map(({ text }) => text).join("\n"))
						if (decoded.value.images !== undefined) {
							unsentImages.push(...decoded.value.images)
						}
					}
				}
				return false
			})
			return { sent, unsentTexts, unsentImages }
		})

	/** The turn each of these user messages is in now. Reads from the oldest of them to the newest message. */
	const readMessageTurns = (sessionId: SessionId, seqs: ReadonlyArray<number>) =>
		Effect.gen(function* () {
			const turns = new Map<number, number>()
			yield* readEvents(
				sessionId,
				{ afterSeq: Math.min(...seqs) - 1, types: ["user.message"] },
				(event) => {
					if (seqs.includes(event.seq)) {
						turns.set(event.seq, event.turn)
					}
					return turns.size === seqs.length
				},
			)
			return turns
		})

	return {
		directory,
		tenants,
		sessionRunner,
		readPublishedTurnReply,
		pendingApprovals,
		readSessionMessageState,
		readMessageTurns,
		inputs,
		vault,
		images,
		digest,
		secrets,
		random,
		target,
		network,
		webhookEvents,
		subscription,
		registerWebhook,
		unregisterWebhook,
		pendingWindow,
		audited,
		auditStore,
		mover,
		sessionClient,
	}
}).pipe(
	Effect.map((services) =>
		Effect.gen(function* () {
			const {
				directory,
				tenants,
				sessionRunner,
				readPublishedTurnReply,
				pendingApprovals,
				readSessionMessageState,
				readMessageTurns,
				inputs,
				vault,
				images,
				digest,
				secrets,
				random,
				target,
				network,
				webhookEvents,
				subscription,
				registerWebhook,
				unregisterWebhook,
				pendingWindow,
				audited,
				auditStore,
				mover,
				sessionClient,
			} = services
			const { storage: stored } = yield* ObjectState
			// A delivery or a send can still be at work when the channel is erased, so every write asks first.
			const storage = {
				...stored,
				put: <T>(key: string, value: T) =>
					Effect.flatMap(stored.get(ERASED), (erased) =>
						erased === undefined ? stored.put(key, value) : Effect.void,
					),
			}
			const hold = Semaphore.makeUnsafe(1)
			const creating = Semaphore.makeUnsafe(1)
			const binding = storage.get<Binding>(BINDING)

			// IDs sort by time, so the oldest events are the first keys: each write sweeps a few of them.
			const record = Effect.fnUntraced(function* (
				channelId: string,
				outcome: ChannelEvent["outcome"],
				thread: string | undefined,
				detail: Pick<ChannelEvent, "paired" | "reason" | "sender" | "session_id"> = {},
			) {
				const at = yield* Clock.currentTimeMillis
				const conversation =
					thread === undefined ? undefined : yield* conversationIdOf(digest, channelId, thread)
				// The sequence orders events written in the same millisecond.
				const sequence = ((yield* storage.get<number>(EVENT_SEQUENCE)) ?? 0) + 1
				yield* storage.put(EVENT_SEQUENCE, sequence)
				const id = `che_${[at, sequence].map((part) => part.toString(16).padStart(12, "0")).join("")}`
				yield* storage.put(`${EVENT}${id}`, {
					...detail,
					id,
					outcome,
					at,
					...(conversation === undefined ? {} : { conversation_id: conversation }),
				} satisfies ChannelEvent)
				const count = ((yield* storage.get<number>(EVENT_COUNT)) ?? 0) + 1
				const oldest = yield* storage.list<ChannelEvent>({ prefix: EVENT, limit: EVENT_SWEEP })
				const stale = [...oldest].flatMap(([key, event], index) =>
					at - event.at >= EVENT_RETENTION_MS || index < count - MAX_EVENTS ? [key] : [],
				)
				if (stale.length > 0) {
					yield* storage.delete(stale)
				}
				yield* storage.put(EVENT_COUNT, count - stale.length)
			})

			// Tells the workspace's webhooks; the same failure of the same job is one event however often it is reported.
			const reportFailure = Effect.fnUntraced(function* (
				{ channel, workspaceId }: Pick<Binding, "channel" | "workspaceId">,
				thread: string,
				job: string,
				reason: DeliveryFailure,
				sender?: string,
				session?: SessionId,
			) {
				yield* record(channel.id, "failed", thread, {
					reason,
					...senderOf(sender),
					...(session === undefined ? {} : { session_id: session }),
				})
				if (webhookEvents === undefined) {
					return
				}
				const conversation = yield* conversationIdOf(digest, channel.id, thread)
				const stored = yield* storage.get<Conversation>(conversationKey(conversation))
				const id = yield* sha256Json(digest, [channel.id, job, reason])
				yield* webhookEvents
					.publish({
						event_id: `evt_inbound_channel_${id.slice(0, 32)}`,
						event_type: "inbound_channel.delivery_failed",
						resource_type: "inbound_channel",
						resource_id: channel.id,
						workspace_id: workspaceId,
						occurred_at: yield* Clock.currentTimeMillis,
						data: { reason, ...(stored === undefined ? {} : { conversation_id: conversation }) },
					})
					.pipe(
						Effect.catchCause((cause) => Effect.logWarning("Webhook event not published", cause)),
					)
			})
			/** Tells the workspace's webhooks that a sender got an identity; `occasion` tells one link of a sender from the next. */
			const reportIdentity = Effect.fnUntraced(function* (
				workspaceId: WorkspaceId,
				channelId: string,
				identityId: string,
				occasion: string | number,
			) {
				if (webhookEvents === undefined) {
					return
				}
				const id = yield* sha256Json(digest, [channelId, identityId, occasion])
				yield* webhookEvents
					.publish({
						event_id: `evt_inbound_channel_${id.slice(0, 32)}`,
						event_type: "inbound_channel.identity_created",
						resource_type: "inbound_channel",
						resource_id: channelId,
						workspace_id: workspaceId,
						occurred_at: yield* Clock.currentTimeMillis,
						data: { identity_id: identityId },
					})
					.pipe(
						Effect.catchCause((cause) => Effect.logWarning("Webhook event not published", cause)),
					)
			})
			let bearer: (Bearer & { readonly authorization: string }) | undefined

			const keysFor = Effect.fnUntraced(function* (
				source: string,
				keys: { readonly url: string; readonly maxAgeSeconds: number },
				now: number,
				kid: string | null,
			) {
				const stored = yield* storage.get<KeySet>(KEYS)
				const cached =
					stored !== undefined &&
					stored.url === keys.url &&
					stored.fetchedAtMs <= now &&
					now - stored.fetchedAtMs < keys.maxAgeSeconds * 1000
						? stored
						: undefined
				if (cached !== undefined) {
					if (kid === null || cached.keys.some((key) => key.kid === kid)) {
						return cached
					}
					const refetched = (yield* storage.get<number>(KEYS_REFETCHED)) ?? 0
					if (now - Math.max(cached.fetchedAtMs, refetched) < KEY_REFETCH_MS) {
						return cached
					}
					yield* storage.put(KEYS_REFETCHED, now)
				}
				const fetched = yield* Effect.promise(() => fetchKeySet(network, source, keys.url, now))
				if (fetched !== null) {
					yield* storage.put(KEYS, fetched)
				}
				return fetched ?? cached ?? null
			})

			const bearerFor = Effect.fnUntraced(function* (
				owned: Binding,
				grant: TokenGrant,
				callId: string,
			) {
				const now = yield* Clock.currentTimeMillis
				if (bearer?.authorization === owned.authorization && now < bearer.expiresAt) {
					return bearer.token
				}
				const minted = yield* vault.call(
					owned,
					tokenRequest(grant, owned.channel.bot_user_id),
					callId,
					owned.authorization,
				)
				const read =
					minted === null ? null : yield* Effect.promise(() => readBearer(minted.response, now))
				if (read === null) {
					return null
				}
				bearer = { ...read, authorization: owned.authorization }
				return read.token
			})

			const replyWithBearer = (
				owned: Binding,
				source: string,
				address: ChannelAddress,
				content: string | ChannelActionMessage,
				callId: string,
			) =>
				Effect.flatMap(
					Effect.try({
						try: () =>
							typeof content === "string"
								? channelReplyRequest(source, address, content)
								: channelActionRequest(source, address, content),
						catch: () => "invalid_reply" as const,
					}).pipe(Effect.option),
					(prepared) =>
						sendWithBearer(owned, source, Option.getOrNull(prepared), callId, (response) =>
							typeof content === "string"
								? readChannelReply(source, response).then(({ ok }) => ok)
								: readChannelAction(source, response).then(({ ok }) => ok),
						),
				)

			const inactiveVault = Effect.fnUntraced(function* (
				workspace: WorkspaceId,
				vaultIds: ReadonlyArray<VaultId>,
			) {
				const tenant = tenants.forTenant(workspace)
				for (const vaultId of vaultIds) {
					const held = yield* tenant.getVault(vaultId)
					if (held === null || held.status !== "active" || held.workspace_id !== workspace) {
						return vaultId
					}
				}
				return null
			})

			/** Sends a message; `reads` names the statuses whose answer says whether it was taken. */
			const sendRequest = Effect.fnUntraced(function* (
				request: Request,
				reads: (status: number) => boolean,
				read: (response: Response) => Promise<boolean>,
			): Effect.fn.Return<ChannelSendOutcome> {
				const response = yield* Effect.promise(() =>
					fetchWithoutRedirect(
						network,
						new Request(request, { signal: AbortSignal.timeout(30_000) }),
					),
				)
				if (response === null) {
					return { status: "uncertain" }
				}
				if (reads(response.status)) {
					return (yield* Effect.promise(() => read(response)))
						? { status: "sent" }
						: { status: "refused" }
				}
				yield* Effect.promise(
					() => response.body?.cancel().catch(() => undefined) ?? Promise.resolve(),
				)
				return channelSendFailure(
					response.status,
					response.headers.get("retry-after"),
					yield* Clock.currentTimeMillis,
				)
			})

			const sendWithBearer = Effect.fnUntraced(function* (
				owned: Binding,
				source: string,
				prepared: { readonly credential: string; readonly request: Request } | null,
				callId: string,
				read: (response: Response) => Promise<boolean>,
			): Effect.fn.Return<ChannelSendOutcome> {
				const grant = yield* Effect.promise(() => tokenGrant(source, owned.channel.settings))
				if (grant === null || prepared === null || prepared.credential !== grant.credential) {
					return { status: "refused" }
				}
				const token = yield* bearerFor(owned, grant, `${callId}:token`)
				if (token === null) {
					return { status: "unavailable" }
				}
				const { request } = prepared
				const headers = new Headers(request.headers)
				for (const [name, value] of credentialHeaders(source, grant.credential, {
					access_token: token,
				})) {
					headers.set(name, value)
				}
				const outcome = yield* sendRequest(
					new Request(request, { headers }),
					(status) => status !== 401 && status !== 429 && status < 500,
					read,
				)
				if (outcome.status === "credential") {
					bearer = undefined
				}
				return outcome
			})
			// An identity naming a vault that is no longer active links nobody.
			const identityFor = Effect.fnUntraced(function* (
				{ channel, workspaceId }: Pick<Binding, "channel" | "workspaceId">,
				sender: string | undefined,
			) {
				const identity =
					sender === undefined
						? undefined
						: yield* storage.get<ChannelIdentity>(
								identityKey(yield* identityIdOf(digest, channel.id, sender)),
							)
				if (identity === undefined) {
					return undefined
				}
				return (yield* inactiveVault(workspaceId, identity.vaultIds)) === null
					? identity
					: undefined
			})

			const admitsSender = Effect.fnUntraced(function* (
				owned: Pick<Binding, "channel" | "workspaceId">,
				sender: string | undefined,
			) {
				const { senders } = owned.channel
				if (senders === undefined || senders.type === "any") {
					return true
				}
				if (senders.type === "listed") {
					return sender !== undefined && senders.ids.includes(sender)
				}
				return (yield* identityFor(owned, sender)) !== undefined
			})

			// The sender's identity, made with a vault of their own when the channel gives each sender one.
			const senderIdentity = Effect.fnUntraced(function* (
				owned: Binding,
				sender: string | undefined,
			) {
				if (
					owned.channel.sender_vaults === undefined ||
					sender === undefined ||
					!isSender(sender)
				) {
					return yield* identityFor(owned, sender)
				}
				const { channel, workspaceId } = owned
				const key = identityKey(yield* identityIdOf(digest, channel.id, sender))
				const fresh: ChannelIdentity = {
					id: key.slice(IDENTITY.length),
					sender,
					vaultIds: [VaultId.make(yield* randomId(random, "vlt"))],
					createdAt: yield* Clock.currentTimeMillis,
					creating: true,
				}
				// The identity is stored first, so a creation cut short finishes with the same vault.
				const stored = yield* storage.transaction(
					Effect.gen(function* () {
						const existing = yield* storage.get<ChannelIdentity>(key)
						const made = (yield* storage.get<number>(SENDER_VAULTS)) ?? 0
						if (existing !== undefined || made >= MAX_CHANNEL_SENDER_VAULTS) {
							return existing
						}
						yield* storage.put(SENDER_VAULTS, made + 1)
						yield* storage.put(key, fresh)
						return fresh
					}),
				)
				const [vaultId] = stored?.vaultIds ?? []
				if (stored?.creating === true && vaultId !== undefined) {
					const created = yield* tenants.forTenant(workspaceId).createVault({
						id: vaultId,
						workspace_id: workspaceId,
						display_name: truncateText(`Channel sender ${sender}`, MAX_VAULT_DISPLAY_NAME_LENGTH),
						metadata_json: encodeResourceMetadata({
							channel_id: channel.id,
							channel_sender: sender,
						}),
					})
					if (created.status === "erasing") {
						return undefined
					}
					yield* tenants.directory.registerVaultDirectory(vaultId, workspaceId)
					if (created.status === "created") {
						yield* audited(
							publishVaultEvent(
								{ webhookEvents, random },
								{
									event_type: "vault.created",
									resource_type: "vault",
									resource_id: vaultId,
									workspace_id: workspaceId,
								},
							),
						)
					}
					const action = "channel_identity.created"
					const detail = { channel_id: channel.id, sender, vault_ids: stored.vaultIds }
					// A creation cut short after this record finds it when it resumes: no other names this vault.
					const { records } = yield* auditStore.list(workspaceId, {
						action,
						resource_id: stored.id,
						limit: 1,
					})
					if (records[0]?.detail_json !== canonicalJson(detail)) {
						yield* audited(
							appendWorkspaceAudit({
								workspace_id: workspaceId,
								action,
								resource_id: stored.id,
								detail,
							}),
						)
					}
					yield* reportIdentity(workspaceId, channel.id, stored.id, stored.createdAt)
					yield* storage.transaction(
						Effect.gen(function* () {
							const current = yield* storage.get<ChannelIdentity>(key)
							if (current?.creating === true && current.vaultIds[0] === vaultId) {
								const { creating: _creating, ...linked } = current
								yield* storage.put(key, linked)
							}
						}),
					)
				}
				return yield* identityFor(owned, sender)
			})

			/** The session that takes a thread's messages, while it runs for the channel's agent. */
			const holderOf = Effect.fnUntraced(function* (owned: Binding, thread: string) {
				const key = takenKey(yield* conversationIdOf(digest, owned.channel.id, thread))
				const taken = yield* storage.get<SessionId>(key)
				if (taken === undefined) {
					return null
				}
				const holder = yield* sessionRunner.getSession(taken, owned.workspaceId)
				if (
					holder !== null &&
					holder.agent_id === owned.channel.agent_id &&
					holder.status !== "terminated"
				) {
					return taken
				}
				yield* storage.delete(key)
				return null
			})

			const sessionIdFor = Effect.fnUntraced(function* (
				owned: Binding,
				job: Pick<DeliveryJob, "thread" | "kind" | "sender">,
				/** `identityFor` names the session without making the sender a vault. */
				identityOf: typeof senderIdentity = senderIdentity,
			) {
				// A shared conversation never runs with one member's vaults.
				const identity = job.kind === "direct" ? yield* identityOf(owned, job.sender) : undefined
				const session = SessionId.make(
					yield* idempotentId(digest, "sess", [
						"channel",
						owned.workspaceId,
						owned.channel.id,
						owned.channel.application_id,
						owned.channel.team_id,
						owned.channel.bot_user_id,
						job.thread,
						owned.channel.agent_id,
						owned.channel.environment_id,
						...(identity === undefined ? [] : ["identity", ...identity.vaultIds]),
					]),
				)
				return { identity, session }
			})

			const sessionFor = Effect.fnUntraced(function* (
				owned: Binding,
				job: Pick<DeliveryJob, "thread" | "kind" | "sender" | "address">,
				test?: { readonly title: string; readonly metadata: Readonly<Record<string, string>> },
			) {
				const { identity, session } = yield* sessionIdFor(owned, job)
				const [connectVault, ...otherVaults] = identity?.vaultIds ?? []
				const sessionInputs =
					identity === undefined
						? owned.sessionInputs
						: { ...owned.sessionInputs, vault_ids: identity.vaultIds }
				const current = yield* sessionRunner.getSession(session)
				if (current !== null) {
					if (current.workspace_id !== owned.workspaceId || current.status === "terminated") {
						return null
					}
					return current.agent_id === owned.channel.agent_id &&
						current.environment_id === owned.channel.environment_id
						? session
						: null
				}
				const agent = yield* target(owned.channel, owned.workspaceId)
				if (agent === null) {
					const bound = yield* tenants
						.forTenant(owned.workspaceId)
						.getAgentV2(owned.channel.agent_id)
					return bound?.status === "archived" ? ("agent_archived" as const) : null
				}
				// A test is no traffic, so it stays out of an experiment.
				const { version, experimentId } = yield* unpinnedVersion(
					digest,
					agent,
					test === undefined ? { id: session, actor: job.sender } : undefined,
				)
				const prepared = yield* inputs
					.resolve(
						session,
						AgentId.make(owned.channel.agent_id),
						version,
						EnvironmentId.make(owned.channel.environment_id),
						sessionInputs,
						undefined,
						owned.workspaceId,
					)
					.pipe(Effect.result)
				if (Result.isFailure(prepared)) {
					const error = prepared.failure
					return error.retryable ? ("retry" as const) : null
				}
				const tenant = tenants.forTenant(owned.workspaceId)
				const agentHead = yield* tenant.getAgentV2(owned.channel.agent_id)
				if (
					agentHead === null ||
					agentHead.workspace_id !== owned.workspaceId ||
					agentHead.status !== "active"
				) {
					return null
				}
				const agentVersion = yield* tenant.getAgentVersionV2(owned.channel.agent_id, version)
				const mcpServerCredentials = Option.getOrElse(
					decodeMcpServerCredentialsJson(
						prepared.success.mcp_server_credentials || NO_MCP_SERVER_CREDENTIALS,
					),
					() => [],
				)
				const machineCredentials =
					"machine_credentials" in prepared.success &&
					prepared.success.machine_credentials !== undefined
						? Option.getOrElse(
								decodeMachineCredentialsJson(prepared.success.machine_credentials),
								() => [],
							)
						: []
				const conversation =
					job.kind === undefined
						? undefined
						: yield* conversationIdOf(digest, owned.channel.id, job.thread)
				const named = test ?? {
					title: `${owned.channel.type} · ${job.address?.space ?? job.thread}`,
					metadata: {
						inbound_channel_id: owned.channel.id,
						...(conversation === undefined ? {} : { channel_conversation_id: conversation }),
					},
				}
				if (experimentId !== undefined) {
					// Before the session opens: a retry finds it open and stops above.
					yield* tenant.recordExperimentSession(experimentId, session, version)
				}
				return yield* sessionRunner
					.openSession({
						session_id: session,
						workspace_id: owned.workspaceId,
						agent_id: owned.channel.agent_id,
						agent_version: version,
						environment_id: owned.channel.environment_id,
						harness: agentVersion?.harness ?? agentHead.harness,
						model: agentVersion?.model_id ?? agentHead.model_id,
						agent_default_model_spend_limit_micro_usd: (agentVersion ?? agentHead)
							.default_model_spend_limit_micro_usd,
						title: named.title,
						metadata_json: JSON.stringify(named.metadata),
						resources: prepared.success.resources,
						mcp_server_credentials: mcpServerCredentials,
						machine_credentials: machineCredentials,
						vault_ids: [...sessionInputs.vault_ids],
						...(conversation === undefined ? {} : { channel_conversation: conversation }),
						...(owned.connectOrigin === undefined ||
						connectVault === undefined ||
						otherVaults.length > 0
							? {}
							: { connect_vault: connectVault }),
					})
					.pipe(
						(open) =>
							openCounted(
								tenant,
								experimentId,
								{ session_id: session, agent_version: version },
								open,
							),
						Effect.as(session),
						Effect.catchTag("WorkspaceModelUnset", ({ message }) =>
							Effect.as(
								Effect.logWarning("The channel's session did not open", {
									channel_id: owned.channel.id,
									message,
								}),
								null,
							),
						),
					)
			})

			const replyRoute = (owned: Binding) => {
				if (owned.channel.type === "discord") {
					return {
						source: owned.channel.type,
						catalog: undefined,
						form: null,
						maxReplyCharacters: discordMaxReplyCharacters,
					}
				}
				const source = channelSource(owned)
				const catalog = typeof source === "string" ? catalogChannel(source) : undefined
				const form = formAddress(owned.channel)
				const transport =
					form === null || source === undefined ? null : formMessageTransport(source)
				const maxReplyCharacters =
					transport?.maxReplyCharacters ??
					(owned.resource === undefined ? undefined : 16_384) ??
					(typeof source === "string"
						? catalog?.channel.maxReplyCharacters
						: source?.surfaces?.channel?.maxReplyCharacters)
				return source === undefined || maxReplyCharacters === undefined
					? null
					: { source, catalog, form, maxReplyCharacters }
			}

			const indicateTyping = Effect.fnUntraced(function* (
				owned: Binding,
				route: NonNullable<ReturnType<typeof replyRoute>>,
				address: ChannelAddress | undefined,
				messageId: string | undefined,
				callId: string,
			) {
				if (
					address === undefined ||
					owned.resource !== undefined ||
					route.form !== null ||
					owned.channel.type === "discord" ||
					(typeof route.source === "string" && tokenChannel(route.source) !== undefined)
				) {
					return
				}
				yield* vault.typing(owned, route.source, address, messageId, callId)
			})

			const deliverText = Effect.fnUntraced(function* (
				owned: Binding,
				{ source, catalog, form }: NonNullable<ReturnType<typeof replyRoute>>,
				thread: string,
				address: ChannelAddress | undefined,
				content: string | ChannelActionMessage,
				key: string,
				replyScope: ReadonlyArray<unknown>,
			): Effect.fn.Return<ChannelSendOutcome> {
				const resource = owned.resource
				const shared =
					owned.channel.identity_id !== undefined &&
					catalog?.surface.shared_conversation !== undefined
				const keyed =
					(typeof source === "string" ? catalog?.surface : source.reference.surfaces.channel)?.reply
						.idempotency_key === true
				const replyId =
					keyed || owned.sealedReplySigningSecret !== undefined
						? yield* idempotentId(digest, "reply", replyScope)
						: undefined
				const replySignature =
					owned.sealedReplySigningSecret === undefined || replyId === undefined
						? undefined
						: {
								secret: yield* secrets.open(
									replySigningScope(owned.channel.id),
									owned.sealedReplySigningSecret,
								),
								id: replyId,
								timestampSeconds: Math.floor((yield* Clock.currentTimeMillis) / 1000),
							}
				if (typeof content !== "string" && (resource !== undefined || form !== null)) {
					return { status: "refused" }
				}
				const text = typeof content === "string" ? content : content.text
				if (resource !== undefined) {
					return yield* vault.resource.reply(
						owned,
						source,
						thread,
						{
							inputs: resource.config.inputs,
							tenant: resource.config.tenant,
							sender: owned.channel.bot_user_id,
						},
						text,
						key,
					)
				}
				if (form !== null) {
					return yield* vault.replyForm(owned, source, form, thread, text, key)
				}
				if (address === undefined) {
					return { status: "refused" }
				}
				return yield* typeof source === "string" && tokenChannel(source) !== undefined
					? replyWithBearer(owned, source, address, content, key)
					: vault.reply(
							owned,
							source,
							address,
							content,
							key,
							shared ? owned.channel.bot_user_id : undefined,
							replySignature,
							replyId,
						)
			})

			/** What edits or follows up a Discord interaction, while its token is still valid. */
			const interactionOf = Effect.fnUntraced(function* (
				owned: Binding,
				address: ChannelAddress | undefined,
				receivedAt: number,
			) {
				return address === undefined ||
					address.thread === null ||
					address.route === undefined ||
					!discordTokenUsable(receivedAt, yield* Clock.currentTimeMillis)
					? undefined
					: {
							application: address.route,
							space: address.space,
							token: yield* secrets.open(discordTokenScope(owned.channel.id), address.thread),
						}
			})

			const replyDiscord = Effect.fnUntraced(function* (
				owned: Binding,
				address: ChannelAddress | undefined,
				text: string,
				key: string,
				receivedAt: number | undefined,
			): Effect.fn.Return<ChannelSendOutcome> {
				if (address === undefined) {
					return { status: "refused" }
				}
				const now = yield* Clock.currentTimeMillis
				const interaction =
					receivedAt === undefined ? undefined : yield* interactionOf(owned, address, receivedAt)
				if (interaction !== undefined) {
					const request = discordReplyRequest(interaction.application, interaction.token, text)
					const response = yield* Effect.promise(() =>
						fetchWithoutRedirect(
							network,
							new Request(request, { signal: AbortSignal.timeout(30_000) }),
						),
					)
					yield* Effect.promise(
						() => response?.body?.cancel().catch(() => undefined) ?? Promise.resolve(),
					)
					if (response === null) {
						return { status: "uncertain" }
					}
					if (response.status === 200) {
						return { status: "sent" }
					}
					if (response.status !== 401 && response.status !== 404) {
						return channelSendFailure(response.status, response.headers.get("retry-after"), now)
					}
				}
				return yield* vault.post(owned, discordMessageRequest(address.space, text), key)
			})

			const sendPart = (
				owned: Binding,
				route: NonNullable<ReturnType<typeof replyRoute>>,
				job: ReplyJob,
				text: string,
				callId: string,
				scope: ReadonlyArray<unknown>,
				// The interaction token edits one message, so only that message may use it.
				edits: boolean,
			) =>
				owned.channel.type === "discord"
					? replyDiscord(owned, job.address, text, callId, edits ? job.receivedAt : undefined)
					: deliverText(owned, route, job.thread, job.address, text, callId, [
							owned.channel.id,
							job.session,
							job.turn,
							...scope,
						])

			// Discord's interaction requests are allowed by the token in their URL.
			const sendUnsigned = (request: Request, read: (response: Response) => Promise<boolean>) =>
				sendRequest(request, (status) => status === 200, read)

			const buttonLimits = (owned: Binding, route: NonNullable<ReturnType<typeof replyRoute>>) =>
				route.form !== null || owned.resource !== undefined
					? Effect.succeed(null)
					: Effect.try({
							try: () => channelActionLimits(route.source),
							catch: () => "no_actions" as const,
						}).pipe(Effect.orElseSucceed(() => null))

			const sendButtons = Effect.fnUntraced(function* (
				owned: Binding,
				route: NonNullable<ReturnType<typeof replyRoute>>,
				job: ReplyJob,
				message: ChannelActionMessage,
				callId: string,
				scope: ReadonlyArray<unknown>,
			): Effect.fn.Return<ChannelSendOutcome> {
				if (owned.channel.type !== "discord") {
					return yield* deliverText(owned, route, job.thread, job.address, message, callId, [
						owned.channel.id,
						job.session,
						job.turn,
						...scope,
					])
				}
				// Buttons follow up the interaction, so they need its token while it is still valid.
				const interaction = yield* interactionOf(owned, job.address, job.receivedAt)
				if (interaction === undefined) {
					return { status: "refused" }
				}
				const { application, space, token } = interaction
				const request = yield* Effect.try({
					try: () => discordActionRequest(application, space, token, message),
					catch: () => "invalid_actions" as const,
				}).pipe(Effect.option)
				return Option.isNone(request)
					? { status: "refused" }
					: yield* sendUnsigned(request.value, (response) =>
							readChannelAction("discord", response).then(({ ok }) => ok),
						)
			})

			/** Stores what a press of the buttons of `token` answers. */
			const keepPrompt = Effect.fnUntraced(function* (
				job: ReplyJob,
				toolUseId: string,
				token: string,
			) {
				yield* storage.put(promptKey(token), {
					session: job.session,
					turn: job.turn,
					toolUseId,
					thread: job.thread,
					receivedAt: job.receivedAt,
					...(job.address === undefined ? {} : { address: job.address }),
				} satisfies ApprovalPrompt)
				yield* forget.schedule(promptKey(token), {
					after: Duration.millis(PROMPT_MS),
					payload: promptKey(token),
				})
			})

			/**
			 * Asks in the chat for approval of the turn's waiting calls. A request the vendor puts off is sent again
			 * like a reply, while a call it asks about still waits. Returns when the next one is due.
			 */
			const askInChat = Effect.fnUntraced(function* (
				owned: Binding,
				route: NonNullable<ReturnType<typeof replyRoute>>,
				job: ReplyJob,
				key: string,
			) {
				const waiting = new Map(
					(yield* pendingApprovals(job.session, job.turn)).map((call) => [call.tool_use_id, call]),
				)
				const limits = yield* buttonLimits(owned, route)
				const known = job.asked ?? []
				const fresh = [...waiting.keys()].filter((id) => !known.includes(id))
				const told = limits === null ? fresh : fresh.slice(0, MAX_PROMPTS)
				const asked = [...known, ...told].slice(-MAX_ASKED)
				const groups = limits === null ? [told] : told.map((id) => [id])
				let requests: ReadonlyArray<ApprovalRequest> = [
					...(job.requests ?? []),
					...groups.map((calls) => ({ calls, attempts: 0, at: 0 })),
				].filter(({ calls }) => calls.some((id) => waiting.has(id)))
				const keep = (next: typeof requests) =>
					Effect.suspend(() => {
						requests = next
						return storage.put(key, { ...job, asked, requests } satisfies ReplyJob)
					})
				for (;;) {
					const [request, ...others] = requests
					const now = yield* Clock.currentTimeMillis
					if (request === undefined || request.at > now) {
						return request?.at
					}
					const [first = ""] = request.calls
					const calls = request.calls.flatMap((id) => waiting.get(id) ?? [])
					const report = (status: keyof typeof REPLY_FAILURES) =>
						reportFailure(
							owned,
							job.thread,
							`${key}:approval:${first}`,
							REPLY_FAILURES[status],
							undefined,
							job.session,
						)
					if (request.sending) {
						// The channel stopped during this send. It may have arrived, so it is not repeated.
						yield* report("uncertain")
						yield* keep(others)
						continue
					}
					const [call] = calls
					let token = request.token
					if (limits !== null && call !== undefined && request.text !== true) {
						token ??= yield* randomId(random, PROMPT_TOKEN)
						if (request.token === undefined) {
							yield* keepPrompt(job, call.tool_use_id, token)
						}
					}
					const { token: _, ...plain } = request
					const current = token === undefined ? plain : { ...plain, token }
					yield* keep([{ ...current, sending: true }, ...others])
					const callId = `${key}:approval:${first}:${request.attempts}`
					const scope = ["approval", first]
					const buttons =
						token === undefined || call === undefined || limits === null
							? null
							: approvalButtons(call, token, limits)
					const outcome: ChannelSendOutcome =
						token === undefined
							? yield* sendPart(
									owned,
									route,
									job,
									approvalNotice(
										calls.map(({ tool_name }) => tool_name),
										limits === null ? undefined : call,
									),
									`${callId}:text`,
									limits === null ? scope : [...scope, "text"],
									true,
								)
							: buttons === null
								? { status: "refused" }
								: yield* sendButtons(owned, route, job, buttons, callId, scope).pipe(
										Effect.catchDefect(() => Effect.succeed({ status: "refused" } as const)),
									)
					if (token !== undefined && outcome.status === "refused") {
						// An earlier try that failed may have shown its buttons, so they still work.
						if (request.attempts === 0) {
							yield* storage.delete(promptKey(token))
						}
						yield* keep([{ calls: request.calls, text: true, attempts: 0, at: now }, ...others])
						continue
					}
					if (outcome.status === "throttled" || outcome.status === "unavailable") {
						const at =
							(yield* Clock.currentTimeMillis) + replyWaitMs(request.attempts, outcome.retryAfterMs)
						if (request.attempts < MAX_REPLY_ATTEMPTS && at < job.receivedAt + REPLY_MS) {
							yield* keep([{ ...current, attempts: request.attempts + 1, at }, ...others])
							return at
						}
					}
					if (outcome.status !== "sent") {
						yield* report(outcome.status)
					}
					yield* keep(others)
				}
			})

			// Stores the wait for a turn's reply, unless the turn has one.
			const awaitReply = Effect.fnUntraced(function* (wait: ReplyJob) {
				const key = replyKey(wait.session, wait.turn)
				if ((yield* storage.get<ReplyJob>(key)) === undefined) {
					yield* storage.put(key, wait)
					yield* reply.schedule(key, { after: "1 second", payload: key })
					yield* forget.schedule(key, { after: "2 days", payload: key })
				}
			})

			const keepSent = Effect.fnUntraced(function* ({ wait, id, sent }: Admitted) {
				const key = `${sentPrefix(wait.session, wait.turn)}${id}`
				yield* storage.put(key, sent)
				yield* forget.schedule(key, { after: "2 days", payload: key })
			})

			// A message the turn ended without reading was moved to a later turn, which answers it there.
			const followMoved = Effect.fnUntraced(function* (job: ReplyJob) {
				const sent = yield* storage.list<SentMessage>({
					prefix: sentPrefix(job.session, job.turn),
				})
				if (sent.size === 0) {
					return
				}
				const turns = yield* readMessageTurns(
					job.session,
					[...sent.values()].map(({ seq }) => seq),
				)
				for (const [key, { seq, ...from }] of sent) {
					const turn = turns.get(seq)
					yield* storage.transaction(
						Effect.gen(function* () {
							if (turn !== undefined && turn > job.turn) {
								yield* awaitReply({
									session: job.session,
									thread: job.thread,
									turn,
									state: "pending",
									...from,
								})
							}
							yield* storage.delete(key)
						}),
					)
				}
			})

			// A wait that is over follows nothing, so a message sent into its turn waits where it is now.
			const placed = Effect.fnUntraced(function* (taken: Admitted) {
				const { wait, sent } = taken
				const waiting = yield* storage.get<ReplyJob>(replyKey(wait.session, wait.turn))
				if (waiting === undefined || waiting.state === "pending") {
					return taken
				}
				const turn = (yield* readMessageTurns(wait.session, [sent.seq])).get(sent.seq)
				return turn === undefined || turn <= wait.turn
					? taken
					: { ...taken, wait: { ...wait, turn } }
			})

			/**
			 * The key of an earlier reply that is ready but not sent, so a conversation reads in order. Replies run one
			 * at a time, so one found in the middle of a send was cut off there. It is never sent again.
			 */
			const replyAhead = Effect.fnUntraced(function* (job: ReplyJob) {
				if (job.behind !== undefined) {
					const known = yield* storage.get<ReplyJob>(job.behind)
					if (known?.state === "pending") {
						return job.behind
					}
				}
				const waits = yield* storage.list<ReplyJob>({ prefix: replyKey(job.session, "") })
				for (const [key, wait] of waits) {
					if (
						wait.thread === job.thread &&
						wait.turn < job.turn &&
						wait.state === "pending" &&
						(yield* readPublishedTurnReply(job.session, wait.turn))?.type === "reply"
					) {
						return key
					}
				}
				return undefined
			})

			const runReply = Effect.fnUntraced(function* (key: string) {
				const job = yield* storage.get<ReplyJob>(key)
				if (job === undefined || (job.state !== "pending" && job.state !== "sending")) {
					return
				}
				const owned = yield* binding
				const reportReply = (to: Binding, reason: DeliveryFailure) =>
					reportFailure(to, job.thread, key, reason, undefined, job.session)
				if (job.state === "sending") {
					// The channel stopped during this send. It may have arrived, so it is not repeated.
					if (owned !== undefined) {
						yield* reportReply(owned, REPLY_FAILURES.uncertain)
					}
					yield* storage.put(key, { ...job, state: "uncertain" } satisfies ReplyJob)
					return
				}
				const now = yield* Clock.currentTimeMillis
				const resource = owned?.resource
				if (owned !== undefined && now - job.receivedAt >= REPLY_MS) {
					yield* reportReply(owned, "message_expired")
					yield* storage.delete(key)
					return
				}
				const waited = now - (job.resumedAt ?? job.receivedAt)
				const later = Duration.millis(replyPollMs(waited))
				if (
					owned === undefined ||
					(resource !== undefined &&
						(resource.phase !== "registered" ||
							resource.receipt === undefined ||
							Date.parse(resource.receipt.expiresAt) <= now))
				) {
					yield* storage.delete(key)
					return
				}
				const route = replyRoute(owned)
				if (route === null) {
					yield* storage.delete(key)
					return
				}
				const access = yield* vault.active(owned)
				if (access === "ended") {
					yield* reportReply(owned, "credential_unavailable")
					yield* storage.delete(key)
					return
				}
				if (access === "unavailable") {
					yield* reschedule(reply, key, key, later)
					return
				}
				const turn = yield* readPublishedTurnReply(job.session, job.turn)
				if (turn?.type === "requires_action") {
					const due = yield* askInChat(owned, route, job, key)
					const wait =
						due === undefined ? undefined : Duration.millis(due - (yield* Clock.currentTimeMillis))
					yield* reschedule(reply, key, key, wait === undefined ? later : Duration.min(later, wait))
					return
				}
				if (turn !== undefined) {
					yield* followMoved(job)
				}
				if (turn?.type === "silent") {
					yield* storage.delete(key)
					return
				}
				if (turn?.type !== "reply") {
					// While it is polled every two seconds, an indication every other poll keeps it showing.
					const polls = (yield* reply.getStatus(key))?.progress ?? 0
					if (waited < QUICK_REPLY_MS && polls % 2 === 0) {
						yield* indicateTyping(
							owned,
							route,
							job.address,
							job.messageId,
							`${key}:typing:${polls}`,
						).pipe(Effect.catchDefect(() => Effect.void))
					}
					yield* reschedule(reply, key, key, later)
					return
				}
				const { text } = turn
				// Held past its token, a Discord reply needs the bot's own right to post, which it may lack.
				const behind =
					owned.channel.type === "discord" && discordTokenUsable(job.receivedAt, now)
						? undefined
						: yield* replyAhead(job)
				if (behind !== undefined) {
					if (behind !== job.behind) {
						yield* storage.put(key, { ...job, behind } satisfies ReplyJob)
					}
					yield* reschedule(reply, key, key, later)
					return
				}
				// A text message or a threaded resource reply stays one message, cut at its limit.
				const split =
					route.form !== null || resource !== undefined
						? Option.none()
						: yield* Effect.try({
								try: () => splitText(route.source, text),
								catch: () => "unsplit" as const,
							}).pipe(Effect.option)
				const parts = Option.match(split, {
					onNone: () => [truncateText(text, route.maxReplyCharacters)],
					onSome: (pieces) =>
						pieces.filter((piece) => piece.trim() !== "").slice(0, MAX_REPLY_PARTS),
				})
				let attempts = job.attempts ?? 0
				for (let part = job.part ?? 0; part < parts.length; part++) {
					// Keep this durable fence before an external POST whose receipt can be lost.
					yield* storage.put(key, { ...job, part, attempts, state: "sending" } satisfies ReplyJob)
					const piece = parts[part] ?? ""
					const callId = `${key}:${part}:${attempts}`
					const outcome = yield* sendPart(owned, route, job, piece, callId, [part], part === 0)
					if (outcome.status === "sent") {
						attempts = 0
						continue
					}
					if (outcome.status === "throttled" || outcome.status === "unavailable") {
						const wait = replyWaitMs(attempts, outcome.retryAfterMs)
						if (
							attempts < MAX_REPLY_ATTEMPTS &&
							(yield* Clock.currentTimeMillis) + wait < job.receivedAt + REPLY_MS
						) {
							yield* storage.put(key, {
								...job,
								part,
								attempts: attempts + 1,
								state: "pending",
							} satisfies ReplyJob)
							yield* reschedule(reply, key, key, Duration.millis(wait))
							return
						}
					}
					yield* storage.put(key, {
						...job,
						part,
						attempts,
						state: outcome.status === "uncertain" ? "uncertain" : "failed",
					} satisfies ReplyJob)
					yield* reportReply(owned, REPLY_FAILURES[outcome.status])
					return
				}
				yield* storage.put(key, { ...job, state: "sent" } satisfies ReplyJob)
				if (turn.failed) {
					yield* reportReply(owned, "turn_failed")
				} else {
					yield* record(owned.channel.id, "replied", job.thread, { session_id: job.session })
				}
			})
			const reply: Callback.Callback<string> = yield* Callback.makeCallback(
				"replyToChannelTurn",
				(key: string) => Effect.orDie(hold.withPermits(1)(runReply(key))),
			)

			const forget: Callback.Callback<string> = yield* Callback.makeCallback(
				"expireChannelDelivery",
				(key: string) => Effect.orDie(storage.delete(key)),
			)

			/** One ID for a platform's message, however often it delivers it. */
			const messageDeliveryId = (
				{ channel }: Binding,
				{ thread, deliveryId }: { readonly thread: string; readonly deliveryId: string },
			) => idempotentId(digest, "event", [channel.id, thread, deliveryId])

			const answerPairing: Callback.Callback<string> = yield* Callback.makeCallback(
				"answerChannelPairing",
				(key: string) =>
					Effect.orDie(
						hold.withPermits(1)(
							Effect.gen(function* () {
								const job = yield* storage.get<PairingReply>(key)
								if (job?.linked !== undefined) {
									const { linked, ...answer } = job
									yield* audited(
										appendWorkspaceAudit({
											workspace_id: linked.workspaceId,
											action: "channel_identity.created",
											actor_id: linked.createdBy,
											resource_id: linked.identityId,
											change: key,
											detail: {
												channel_id: linked.channelId,
												sender: linked.sender,
												vault_ids: linked.vaultIds,
												paired: true,
											},
										}),
									)
									yield* reportIdentity(
										linked.workspaceId,
										linked.channelId,
										linked.identityId,
										key,
									)
									yield* storage.put(key, answer)
								}
								const owned = yield* binding
								const route = owned === undefined ? null : replyRoute(owned)
								if (job !== undefined && owned !== undefined && route !== null) {
									yield* deliverText(
										owned,
										route,
										job.thread,
										job.address,
										job.text,
										`channel:${owned.channel.id}:${key}`,
										[owned.channel.id, key],
									).pipe(Effect.catchDefect(() => Effect.void))
								}
								yield* storage.delete(key)
							}),
						),
					),
			)

			const answerPairingSoon = Effect.fnUntraced(function* (
				deliveryId: string,
				reply: PairingReply,
			) {
				const key = pairingReplyKey(deliveryId)
				yield* storage.put(key, reply)
				yield* answerPairing.schedule(key, { after: "1 second", payload: key })
			})

			/**
			 * Links the sender of a direct message that is one of the channel's live codes, in one step with
			 * the code's removal. "unread" leaves the message to be treated as any other, since it was no
			 * live code; "paused" drops it, since this sender or channel used up the hour's tries. A repeated
			 * delivery ends here.
			 */
			const pairSender = Effect.fnUntraced(function* (
				owned: Binding,
				sender: string,
				code: string,
				{
					deliveryId,
					thread,
					address,
				}: Pick<DeliveryJob, "deliveryId" | "thread"> & { readonly address: ChannelAddress },
				now: number,
			) {
				const { id: channelId, sender_vaults } = owned.channel
				if (sender_vaults !== undefined || !vouchesForSender(owned.channel.type)) {
					return "unread" as const
				}
				const seen = seenKey(deliveryId)
				const pausedOr = <A, E, R>(read: (tries: PairingTries) => Effect.Effect<A, E, R>) =>
					storage.transaction(
						Effect.gen(function* () {
							if ((yield* storage.get(seen)) !== undefined) {
								yield* record(channelId, "deduplicated", thread, { sender })
								return "taken" as const
							}
							const tries = triesAt(yield* storage.get<PairingTries>(PAIRING_TRIES), now)
							if (mayTryPairing(tries, sender)) {
								return yield* read(tries)
							}
							yield* record(channelId, "ignored", undefined, { sender })
							if ((yield* binding) !== undefined && shouldTellPaused(tries, sender)) {
								yield* storage.put(PAIRING_TRIES, {
									...tries,
									told: [...tries.told, sender],
								} satisfies PairingTries)
								yield* answerPairingSoon(deliveryId, {
									text: pausedText(tries, now),
									thread,
									address,
								})
							}
							return "paused" as const
						}),
					)
				// Before the code is looked up: a paused sender learns nothing about it.
				const early = yield* pausedOr(() => Effect.succeed(null))
				if (early !== null) {
					return early
				}
				const offerKey = yield* pairingOfferKey(digest, channelId, code)
				const offer = yield* storage.get<PairingOffer>(offerKey)
				const usable =
					offer !== undefined && (yield* inactiveVault(owned.workspaceId, offer.vaultIds)) === null
				const identityId = yield* identityIdOf(digest, channelId, sender)
				return yield* pausedOr((tries) =>
					Effect.gen(function* () {
						const live = yield* storage.list<PairingOffer>({ prefix: PAIRING_OFFER })
						if (
							(yield* binding) === undefined ||
							![...live.values()].some(({ expiresAt }) => now < expiresAt)
						) {
							return "unread" as const
						}
						const held = live.get(offerKey)
						const matches = usable && held !== undefined && now < held.expiresAt
						const linked = (yield* storage.get(identityKey(identityId))) !== undefined
						if (!matches || linked) {
							yield* storage.put(PAIRING_TRIES, {
								...tries,
								senders: [...tries.senders, sender],
							} satisfies PairingTries)
						}
						if (!matches) {
							return "unread" as const
						}
						yield* storage.put(seen, true)
						yield* forget.schedule(seen, { after: "1 day", payload: seen })
						if (linked) {
							yield* answerPairingSoon(deliveryId, { text: ALREADY_LINKED_TEXT, thread, address })
							return "taken" as const
						}
						const { vaultIds, createdBy } = held
						yield* storage.delete(offerKey)
						yield* storage.put(identityKey(identityId), {
							id: identityId,
							sender,
							vaultIds,
							createdAt: now,
						} satisfies ChannelIdentity)
						yield* record(channelId, "received", thread, { sender, paired: true })
						yield* answerPairingSoon(deliveryId, {
							text: LINKED_TEXT,
							thread,
							address,
							linked: {
								workspaceId: owned.workspaceId,
								channelId,
								identityId,
								sender,
								vaultIds,
								createdBy,
							},
						})
						return "taken" as const
					}),
				)
			})

			/** Ends the live codes a message shows to others than the person they were made for. */
			const endShownCodes = Effect.fnUntraced(function* (channelId: string, text: string) {
				const shown = pairingCodesIn(text)
				if (shown.size === 0) {
					return
				}
				const live = yield* storage.list({ prefix: PAIRING_OFFER })
				if (live.size === 0) {
					return
				}
				for (const code of shown) {
					const key = yield* pairingOfferKey(digest, channelId, code)
					if (live.has(key)) {
						yield* storage.delete(key)
					}
				}
			})

			// Replaces the pressed buttons with the decision; null where the vendor cannot edit.
			const updatePrompt = Effect.fnUntraced(function* (
				owned: Binding,
				route: NonNullable<ReturnType<typeof replyRoute>>,
				job: PressJob,
				text: string,
				callId: string,
			): Effect.fn.Return<ChannelSendOutcome | null> {
				const { address, message } = job
				if (message === null) {
					return null
				}
				const source = route.source
				if (owned.channel.type === "discord") {
					const interaction = yield* interactionOf(owned, address, job.receivedAt)
					if (interaction === undefined) {
						return null
					}
					const { application, space, token } = interaction
					const request = yield* Effect.try({
						try: () => discordActionUpdateRequest(application, space, token, message, text),
						catch: () => "invalid_update" as const,
					}).pipe(Effect.option)
					if (Option.isNone(request)) {
						return { status: "refused" }
					}
					return request.value === null
						? null
						: yield* sendUnsigned(request.value, (response) =>
								readChannelActionUpdate("discord", response),
							)
				}
				if (typeof source === "string" && tokenChannel(source) !== undefined) {
					const prepared = yield* Effect.try({
						try: () => channelActionUpdateRequest(source, address, message, text),
						catch: () => "invalid_update" as const,
					}).pipe(Effect.option)
					if (Option.isNone(prepared)) {
						return { status: "refused" }
					}
					return prepared.value === null
						? null
						: yield* sendWithBearer(owned, source, prepared.value, callId, (response) =>
								readChannelActionUpdate(source, response),
							)
				}
				return yield* vault.update(owned, source, address, message, text, callId)
			})

			const runPress = Effect.fnUntraced(function* (id: string) {
				const key = pressKey(id)
				const job = yield* storage.get<PressJob>(key)
				if (job === undefined) {
					return
				}
				const owned = yield* binding
				const route = owned === undefined ? null : replyRoute(owned)
				if (
					owned === undefined ||
					route === null ||
					(yield* Clock.currentTimeMillis) - job.receivedAt >= PRESS_MS
				) {
					yield* storage.delete(key)
					return
				}
				const prompt = yield* storage.get<ApprovalPrompt>(promptKey(job.token))
				const status = (yield* tenants.directory.getWorkspace(owned.workspaceId))?.status
				const closed = status === "erasing" || status === "erased"
				const asked = !closed && prompt?.address?.space === job.address.space ? prompt : undefined
				let text = CLOSED_TEXT
				if (asked !== undefined) {
					const expired = job.receivedAt - asked.receivedAt >= REPLY_MS
					let decision = asked.decision
					if (decision === undefined && !expired) {
						// The same answer the session API's tool confirmation event gives.
						const answered = yield* sessionRunner
							.answerToolConfirmation({
								session_id: asked.session,
								workspace_id: owned.workspaceId,
								tool_use_id: asked.toolUseId,
								allow: job.allow,
								deny_message: null,
								event_id: yield* idempotentCommandId(digest, "channel-press", [
									owned.channel.id,
									id,
								]),
							})
							.pipe(Effect.catchDefect(() => Effect.succeed(null)))
						if (answered === null) {
							yield* reschedule(press, id, id)
							return
						}
						if (answered.status === "ok") {
							decision = job.allow ? APPROVED_TEXT : DENIED_TEXT
							yield* storage.put(promptKey(job.token), {
								...asked,
								decision,
							} satisfies ApprovalPrompt)
							const waiting = replyKey(asked.session, asked.turn)
							const waitingJob = yield* storage.get<ReplyJob>(waiting)
							if (waitingJob !== undefined) {
								yield* storage.put(waiting, {
									...waitingJob,
									resumedAt: yield* Clock.currentTimeMillis,
								} satisfies ReplyJob)
								yield* reschedule(reply, waiting, waiting)
							}
						}
					}
					// Read at each press and never stored here, so it is gone with its session.
					const call = yield* sessionClient
						.forSession(asked.session)
						.getToolConfirmation(toolConfirmationId(asked.session, asked.toolUseId))
						.pipe(Effect.catchDefect(() => Effect.succeed("unread" as const)))
					if (call === "unread") {
						yield* reschedule(press, id, id)
						return
					}
					if (call !== null) {
						decision ??=
							call.status === "approved" || call.status === "denied"
								? ANSWERED_TEXT
								: call.status === "pending" && expired
									? EXPIRED_TEXT
									: UNANSWERED_TEXT
						text = answeredText(call.tool_name, decision)
					}
				}
				const callId = `${key}:update`
				const updated = yield* updatePrompt(owned, route, job, text, callId).pipe(
					Effect.catchDefect(() => Effect.succeed({ status: "uncertain" } as const)),
				)
				if (updated === null && asked?.address !== undefined) {
					yield* sendPart(
						owned,
						route,
						{
							session: asked.session,
							thread: asked.thread,
							turn: asked.turn,
							receivedAt: asked.receivedAt,
							state: "pending",
							address: asked.address,
						},
						text,
						`${callId}:text`,
						["decision", asked.toolUseId, id],
						false,
					).pipe(Effect.catchDefect(() => Effect.void))
				}
				yield* storage.delete(key)
			})
			const press: Callback.Callback<string> = yield* Callback.makeCallback(
				"answerChannelPress",
				(id: string) => Effect.orDie(hold.withPermits(1)(runPress(id))),
			)

			// A press is taken like a message: verified, from an admitted sender, once per delivery.
			const admitPress = Effect.fnUntraced(function* (
				owned: Binding,
				action: ChannelAction,
				address: ChannelAddress,
				receivedAt: number,
			) {
				const parsed = readActionId(action.action)
				if (parsed === null || !(yield* admitsSender(owned, action.sender))) {
					return false
				}
				const deliveryId = yield* idempotentId(digest, "press", [owned.channel.id, action.id])
				return yield* storage.transaction(
					Effect.gen(function* () {
						if ((yield* binding) === undefined) {
							return false
						}
						const seen = seenKey(deliveryId)
						if ((yield* storage.get(seen)) !== undefined) {
							return true
						}
						yield* storage.put(seen, true)
						yield* storage.put(pressKey(deliveryId), {
							token: parsed.token,
							allow: parsed.allow,
							address,
							message: action.message,
							receivedAt,
						} satisfies PressJob)
						yield* press.schedule(deliveryId, { after: "1 second", payload: deliveryId })
						yield* forget.schedule(seen, { after: "1 day", payload: seen })
						return true
					}),
				)
			})

			/** Shows on the channel why a session could not move, or takes away what it shows about that session. */
			const showRefusedUpdate = (
				owned: Binding,
				sessionId: SessionId,
				refused: Binding["channel"]["refused_agent_update"],
			) =>
				storage.transaction(
					Effect.gen(function* () {
						const current = yield* binding
						if (
							current?.channel.agent_id !== owned.channel.agent_id ||
							(refused === undefined
								? current.channel.refused_agent_update?.session_id !== sessionId
								: current.channel.agent_updates !== "follow")
						) {
							return
						}
						yield* storage.put(BINDING, {
							...current,
							channel: {
								...Struct.omit(current.channel, ["refused_agent_update"]),
								...(refused === undefined ? {} : { refused_agent_update: refused }),
							},
						} satisfies Binding)
					}),
				)

			/**
			 * Moves the conversation's idle session to its agent's current version where the channel follows it. The
			 * message goes on whatever happens here: a session that cannot move answers on the version it has.
			 */
			const followAgent = Effect.fnUntraced(function* (owned: Binding, sessionId: SessionId) {
				if (owned.channel.agent_updates !== "follow") {
					return
				}
				const session = yield* sessionRunner.getSession(sessionId, owned.workspaceId)
				if (session === null || session.status !== "idle" || session.requires_action) {
					return
				}
				const shown = owned.channel.refused_agent_update
				if (shown?.session_id === sessionId && shown.agent_version <= session.agent_version) {
					yield* showRefusedUpdate(owned, sessionId, undefined)
				}
				const agent = yield* tenants.forTenant(owned.workspaceId).getAgentV2(owned.channel.agent_id)
				if (
					agent === null ||
					agent.status !== "active" ||
					// Its current version is a candidate, which only a share of new sessions gets.
					agent.experiment !== undefined ||
					agent.version <= session.agent_version
				) {
					return
				}
				const now = yield* Clock.currentTimeMillis
				const last = session.refused_agent_update
				if (
					last !== undefined &&
					agent.version <= last.agent_version &&
					now < last.refused_at + REFUSED_MOVE_RETRY_MS
				) {
					return
				}
				const outcome = yield* mover.move(session, agent.version)
				if (outcome.type === "moved") {
					yield* showRefusedUpdate(owned, sessionId, undefined)
				}
				if (outcome.type === "refused") {
					const refused = { agent_version: agent.version, refused_at: now }
					yield* showRefusedUpdate(owned, sessionId, {
						...refused,
						session_id: sessionId,
						message: outcome.message,
					})
					yield* sessionClient
						.forSession(sessionId)
						.patchSettings({}, { refused_agent_update: refused })
				}
			})

			const admitMessage = Effect.fnUntraced(function* (
				job: DeliveryJob,
			): Effect.fn.Return<Admitted | "retry" | DeliveryFailure | null> {
				const owned = yield* binding
				if (owned === undefined) {
					return null
				}
				const commandId = yield* idempotentCommandId(digest, "channel-message", [
					owned.channel.id,
					job.deliveryId,
				])
				const from = {
					receivedAt: job.receivedAt,
					...(job.address === undefined ? {} : { address: job.address }),
					...(job.messageId === undefined ? {} : { messageId: job.messageId }),
				}
				const replyTo = (
					session: SessionId,
					{ seq, turn }: Pick<SessionEventRow, "seq" | "turn">,
				): Admitted => ({
					wait: { session, thread: job.thread, turn, state: "pending", ...from },
					id: commandId,
					sent: { seq, ...from },
				})
				// An earlier try may have sent the message and lost the receipt.
				const sentBefore = Effect.gen(function* () {
					const session =
						(yield* holderOf(owned, job.thread)) ??
						(yield* sessionIdFor(owned, job, identityFor)).session
					const view = yield* sessionRunner.getSession(session, owned.workspaceId)
					if (view === null) {
						return undefined
					}
					const { sent } = yield* readSessionMessageState(session, view.turn, commandId)
					return sent === undefined ? undefined : replyTo(session, sent)
				})
				if ((yield* Clock.currentTimeMillis) - job.receivedAt >= ADMIT_MS) {
					// A message this old only reads. None of these reads has a typed failure, so the catch ends
					// the message however one fails, where a retry would hold its conversation's later messages.
					const taken = yield* sentBefore.pipe(Effect.catchDefect(() => Effect.undefined))
					return taken ?? "message_expired"
				}
				const access = yield* vault.active(owned)
				if (access !== "active") {
					return access === "unavailable" ? "retry" : "credential_unavailable"
				}
				// The channel may have stopped admitting the sender since the delivery arrived.
				if (!(yield* admitsSender(owned, job.sender))) {
					const taken = yield* sentBefore
					if (taken !== undefined) {
						return taken
					}
					yield* record(owned.channel.id, "ignored", job.thread, {
						...senderOf(job.sender),
						reason: "sender_not_admitted",
					})
					return null
				}
				const holder = yield* holderOf(owned, job.thread)
				// Its session hears each message as the person who wrote it, so one that names nobody is left out.
				if (holder !== null && job.sender === undefined) {
					yield* record(owned.channel.id, "ignored", job.thread, { reason: "sender_not_admitted" })
					return null
				}
				const session = holder ?? (yield* sessionFor(owned, job))
				if (session === "retry") {
					return "retry"
				}
				if (session === "agent_archived") {
					return "agent_archived"
				}
				if (session === null) {
					return "session_unavailable"
				}
				if (holder === null) {
					yield* followAgent(owned, session).pipe(
						Effect.catchDefect((defect) =>
							Effect.logWarning("A channel's session kept its Agent version", defect),
						),
					)
				}
				let defectLogged = job.defectLogged === true
				const orRetry = Effect.catchDefect((defect) => {
					if (defectLogged) {
						return Effect.succeed("retry" as const)
					}
					defectLogged = true
					return Effect.as(
						Effect.logWarning("An attachment could not be prepared", {
							channel: owned.channel.id,
							delivery: job.deliveryId,
							defect,
						}),
						"retry" as const,
					)
				})
				const triedAt = yield* Clock.currentTimeMillis
				/** Set once this try gave a slow file up: the channel waits meanwhile, so its other files get less time. */
				let readMs: number | undefined
				const waitsForAttachment = Effect.fnUntraced(function* (latest: DeliveryJob) {
					const now = yield* Clock.currentTimeMillis
					const waited = now - job.receivedAt
					if (
						(waited >= ATTACHMENT_MS &&
							(job.unreadSince !== undefined || now - triedAt >= SLOW_READ_MS)) ||
						waited >= ADMIT_MS - ADMIT_MARGIN_MS
					) {
						if (now - triedAt >= SLOW_READ_MS) {
							readMs = SLOW_READ_MS
						}
						return false
					}
					if (job.unreadSince === undefined || defectLogged !== (job.defectLogged === true)) {
						yield* storage.put(jobKey(job.deliveryId), {
							...latest,
							unreadSince: job.unreadSince ?? now,
							...(defectLogged ? { defectLogged } : {}),
						})
					}
					return true
				})
				let image = job.image ?? null
				let imageLine = job.imageLine
				if (job.file !== undefined && job.image === undefined) {
					const view = yield* sessionRunner.getSession(session, owned.workspaceId)
					if (view === null) {
						return "retry"
					}
					const prepared = yield* images
						.prepare(owned, owned.channel.type, job.file, view, job.deliveryId)
						.pipe(orRetry)
					if (prepared === "retry" && (yield* waitsForAttachment(job))) {
						return "retry"
					}
					if (prepared !== "retry" && "image" in prepared) {
						image = prepared.image
					} else {
						imageLine =
							prepared === "retry" ? unreadAttachment(job.file, LATE_ATTACHMENT) : prepared.line
					}
				}
				const withImage: DeliveryJob = {
					...job,
					...(job.file === undefined ? {} : { image }),
					...(imageLine === undefined ? {} : { imageLine }),
				}
				if (job.file !== undefined && job.image === undefined) {
					// Fence the message content before a command whose receipt could be lost.
					yield* storage.put(jobKey(job.deliveryId), withImage)
				}
				let documentLines = job.documentLines ?? []
				if (job.documents !== undefined && job.documentLines === undefined) {
					const view = yield* sessionRunner.getSession(session, owned.workspaceId)
					if (view === null) {
						return "retry"
					}
					const resources = [...view.resources]
					const lines: Array<string> = []
					for (const [index, document] of job.documents.entries()) {
						const prepared = yield* images
							.prepareDocument(
								owned,
								owned.channel.type,
								document,
								{ ...view, resources },
								job.deliveryId,
								index,
								readMs,
							)
							.pipe(orRetry)
						if (prepared === "retry") {
							if (yield* waitsForAttachment(withImage)) {
								return "retry"
							}
							lines.push(unreadAttachment(document, LATE_ATTACHMENT))
							continue
						}
						lines.push(prepared.line)
						if (prepared.mount !== undefined) {
							resources.push(prepared.mount)
						}
					}
					documentLines = lines
					yield* storage.put(jobKey(job.deliveryId), { ...withImage, documentLines })
				}
				const written = [job.text, imageLine ?? "", ...documentLines]
					.filter((line) => line !== "")
					.join("\n")
				if (written === "" && image === null) {
					return null
				}
				// Published turns require nonempty user text, including a turn carrying only an image.
				const text = written === "" ? "Image attachment" : written
				const snapshot = yield* sessionRunner.getSession(session, owned.workspaceId)
				if (snapshot === null || snapshot.status === "terminated") {
					return "session_unavailable"
				}
				const messageState = yield* readSessionMessageState(session, snapshot.turn, commandId)
				// Taken by an earlier try whose receipt was lost.
				if (messageState.sent !== undefined) {
					return replyTo(session, messageState.sent)
				}
				if (image !== null && snapshot.status === "running") {
					const next = [...messageState.unsentImages, image]
					const files = yield* readFiles(
						tenants.forTenant(owned.workspaceId),
						next.map(({ file_id }) => file_id),
					)
					const sizes = next.map(({ file_id }) => files.get(file_id)?.size ?? 0)
					if (
						next.length > MAX_MESSAGE_IMAGES ||
						queuedImagesTooLarge([...messageState.unsentTexts, text], sizes) !== undefined
					) {
						return "retry"
					}
				}
				const current = yield* vault.active(owned)
				if (current !== "active") {
					return current === "unavailable" ? "retry" : "credential_unavailable"
				}
				const sent = yield* sessionRunner.sendUserMessage({
					session_id: session,
					workspace_id: owned.workspaceId,
					text,
					...(image === null ? {} : { images: [image] }),
					event_id: commandId,
					// Several people can write to one that took the thread: each message names its own sender, and
					// joins a running turn only when that turn is the same person's.
					...(holder === null
						? {}
						: {
								steers_own_turn_only: true as const,
								...(job.sender === undefined ? {} : { actor: job.sender }),
							}),
					while_running: "steer",
				})
				if (sent.status === "workspace_paused") {
					return "workspace_paused"
				}
				if (sent.status === "not_found" || sent.status === "terminated") {
					return "session_unavailable"
				}
				if (sent.status === "queue_full" || sent.status === "concurrency_limited") {
					return "retry"
				}
				return replyTo(session, { seq: sent.event.seq, turn: sent.turn })
			})
			const work = Effect.fnUntraced(function* (id: string) {
				const job = yield* storage.get<DeliveryJob>(jobKey(id))
				if (job === undefined) {
					return
				}
				const key = queueKey(job.thread)
				const queue = yield* storage.get<ThreadQueue>(key)
				if (queue === undefined || job.position < queue.head) {
					return
				}
				if (job.position > queue.head) {
					yield* reschedule(
						deliver,
						id,
						id,
						Duration.millis((job.position - queue.head) * QUEUE_POLL_MS),
					)
					return
				}
				const admitted = yield* admitMessage(job).pipe(
					Effect.catchDefect(() => Effect.succeed("retry" as const)),
				)
				if (admitted === "retry") {
					yield* reschedule(deliver, id, id)
					return
				}
				const owned = yield* binding
				const taken =
					typeof admitted === "string" || admitted === null ? null : yield* placed(admitted)
				const replyJob = taken?.wait ?? null
				if (typeof admitted === "string" && owned !== undefined) {
					yield* reportFailure(owned, job.thread, jobKey(id), admitted)
				}
				const channel = owned?.channel
				const conversation: Conversation | undefined =
					replyJob === null || job.kind === undefined || channel === undefined
						? undefined
						: {
								id: yield* conversationIdOf(digest, channel.id, job.thread),
								thread: job.thread,
								kind: job.kind,
								session: replyJob.session,
								lastActivityAt: job.receivedAt,
								...senderOf(job.sender),
								...(job.address === undefined
									? {}
									: {
											address:
												channel.type === "discord" ? { ...job.address, thread: null } : job.address,
										}),
							}
				yield* storage.transaction(
					Effect.gen(function* () {
						if (conversation !== undefined) {
							yield* storage.put(conversationKey(conversation.id), conversation)
						}
						if (taken !== null) {
							yield* awaitReply(taken.wait)
							yield* keepSent(taken)
						}
						const head = yield* storage.get<ThreadQueue>(key)
						if (head === undefined || head.head !== job.position) {
							return
						}
						yield* storage.delete(jobKey(id))
						if (head.head === head.tail) {
							yield* storage.delete(key)
						} else {
							yield* storage.put(key, { ...head, head: head.head + 1 })
						}
						const count = (yield* storage.get<number>(PENDING)) ?? 1
						yield* storage.put(PENDING, count - 1)
					}),
				)
			})
			const deliver: Callback.Callback<string> = yield* Callback.makeCallback(
				"deliverChannelMessage",
				(id: string) => Effect.orDie(hold.withPermits(1)(work(id))),
			)

			const insert = (owned: Binding) =>
				storage.transaction(
					Effect.gen(function* () {
						if ((yield* binding) !== undefined || (yield* storage.get(REVOKED)) !== undefined) {
							return false
						}
						// A pending channel's setup gives way to the binding that finishes it.
						yield* storage.delete(SETUP)
						yield* storage.put(BINDING, owned)
						return true
					}),
				)

			const resourcePlan = Effect.fnUntraced(function* (
				owned: ResourceCleanup["binding"],
				channel: ResourceCleanup["channel"],
				registration: ManagedResourceRegistration,
				nowMs: number,
				expiresAt: string,
			): Effect.fn.Return<ChannelResourceSubscriptionInput> {
				return {
					...registration.callbacks,
					nowMs,
					expiresAt,
					inputs: registration.config.inputs,
					nonce: registration.nonce,
					sender: channel.bot_user_id,
					token: yield* secrets.open(channel.id, owned.sealed),
				}
			})

			const scheduleResourceRenewal = Effect.fnUntraced(function* (
				receipt: ResourceSubscriptionReceipt,
				now: number,
				at?: number,
				onlyEarlier = false,
			) {
				const expiry = Date.parse(receipt.expiresAt)
				if (expiry <= now) {
					return
				}
				const status = yield* renewResource.getStatus(RESOURCE_RENEWAL)
				// Keep an earlier queued renewal when another notice asks for the same receipt.
				const due = at ?? expiry - Math.min(60 * 60 * 1000, Math.floor((expiry - now) / 4))
				if (onlyEarlier && status !== undefined && status.scheduledAt <= due) {
					return
				}
				yield* renewResource.schedule(RESOURCE_RENEWAL, {
					at: due,
					payload: receipt,
					progress: (status?.progress ?? 0) + 1,
				})
			})

			const maintainResource = Effect.fnUntraced(function* (receipt: ResourceSubscriptionReceipt) {
				const owned = yield* binding
				const registration = owned?.resource
				const now = yield* Clock.currentTimeMillis
				if (
					owned === undefined ||
					registration?.phase !== "registered" ||
					registration.receipt?.id !== receipt.id ||
					registration.receipt.expiresAt !== receipt.expiresAt
				) {
					return
				}
				if (Date.parse(receipt.expiresAt) <= now) {
					yield* scheduleResourceRecreation(receipt, 0)
					return
				}
				const lifetime = channelResourceSubscriptionLifetime(owned.channel.type)
				if (lifetime === null) {
					return
				}
				const started = registration.renewal
				const renewal = started ?? { nowMs: now, expiresAt: resourceExpiry(lifetime, now) }
				if (started === undefined) {
					yield* storage.put(BINDING, {
						...owned,
						resource: { ...registration, renewal },
					} satisfies Binding)
				}
				const plan = yield* resourcePlan(
					owned,
					owned.channel,
					registration,
					renewal.nowMs,
					renewal.expiresAt,
				)
				const action = started === undefined ? "renew" : "confirm"
				const outcome = yield* vault.resource.subscription(
					owned,
					owned.channel.type,
					plan,
					{ action, id: receipt.id },
					`channel:${owned.channel.id}:resource:${action}:${receipt.expiresAt}`,
				)
				yield* storage.transaction(
					Effect.gen(function* () {
						const latest = yield* binding
						if (
							latest?.resource?.receipt?.id !== receipt.id ||
							latest.resource.receipt.expiresAt !== receipt.expiresAt
						) {
							return
						}
						const finished = yield* Clock.currentTimeMillis
						if (
							outcome.status === "registered" &&
							Date.parse(outcome.receipt.expiresAt) > Date.parse(receipt.expiresAt)
						) {
							const { renewal: _renewal, ...previous } = latest.resource
							yield* storage.put(BINDING, {
								...latest,
								resource: { ...previous, receipt: outcome.receipt, renewedAt: finished },
							} satisfies Binding)
							yield* scheduleResourceRenewal(outcome.receipt, finished)
						} else if (outcome.status === "absent") {
							yield* scheduleResourceRecreation(receipt, 0)
						} else if (outcome.status !== "ended") {
							yield* scheduleResourceRenewal(receipt, finished, finished + 15_000)
						}
					}),
				)
			})

			const renewResource: Callback.Callback<ResourceSubscriptionReceipt> =
				yield* Callback.makeCallback(
					"renewResourceChannel",
					(receipt: ResourceSubscriptionReceipt) =>
						Effect.orDie(hold.withPermits(1)(maintainResource(receipt))),
				)

			const cleanResource = Effect.fnUntraced(function* (key: string) {
				const job = yield* storage.get<ResourceCleanup>(key)
				if (job === undefined) {
					return
				}
				const now = yield* Clock.currentTimeMillis
				const lifetime = channelResourceSubscriptionLifetime(job.channel.type)
				if (lifetime === null || Date.parse(job.receipt.expiresAt) <= now) {
					yield* storage.delete(key)
					return
				}
				const plan = yield* resourcePlan(
					job.binding,
					job.channel,
					job.registration,
					now,
					resourceExpiry(lifetime, now),
				)
				const outcome = yield* vault.resource.subscription(
					job.binding,
					job.channel.type,
					plan,
					{ action: "remove", id: job.receipt.id },
					`channel:${job.channel.id}:remove-resource:${job.receipt.id}`,
				)
				if (outcome.status === "unavailable") {
					const status = yield* removeResource.getStatus(key)
					yield* removeResource.schedule(key, {
						after: "1 minute",
						payload: key,
						progress: (status?.progress ?? 0) + 1,
					})
					return
				}
				yield* storage.delete(key)
			})

			const removeResource: Callback.Callback<string> = yield* Callback.makeCallback(
				"removeResourceChannel",
				(key: string) => Effect.orDie(hold.withPermits(1)(cleanResource(key))),
			)

			const queueResourceCleanup = Effect.fnUntraced(function* (
				owned: ResourceCleanup["binding"],
				channel: ResourceCleanup["channel"],
				registration: ManagedResourceRegistration,
				receipt: ResourceSubscriptionReceipt,
			) {
				const key = resourceCleanupKey(receipt.id)
				const { workspaceId, credential, authorization, sealed } = owned
				const { id, type, bot_user_id } = channel
				yield* storage.put(key, {
					binding: { workspaceId, credential, authorization, sealed },
					channel: { id, type, bot_user_id },
					registration,
					receipt,
				} satisfies ResourceCleanup)
				yield* removeResource.schedule(key, { after: "1 second", payload: key })
			})

			const storeResourceCreation = Effect.fnUntraced(function* (
				owned: Binding,
				registration: ManagedResourceRegistration,
				plan: ResourceRenewal,
			) {
				const { workspaceId, credential, authorization, sealed } = owned
				const { id, type, bot_user_id } = owned.channel
				const key = resourceCreationKey(registration.nonce)
				yield* storage.put(BINDING, owned)
				yield* storage.put(key, {
					binding: { workspaceId, credential, authorization, sealed },
					channel: { id, type, bot_user_id },
					registration,
					plan,
				} satisfies ResourceCreation)
				yield* recoverResourceCreation.schedule(key, {
					at: Math.min(registration.deadline, plan.nowMs + RESOURCE_RECOVERY_INTERVAL_MS),
					payload: key,
				})
			})

			const finishResourceCreation = Effect.fnUntraced(function* (
				attempt: ResourceScope,
				receipt: ResourceSubscriptionReceipt | undefined,
				viaRecovery: boolean,
			) {
				const { nonce } = attempt.registration
				const key = resourceCreationKey(nonce)
				return yield* storage.transaction(
					Effect.gen(function* () {
						if (viaRecovery && (yield* storage.get(key)) === undefined) {
							return null
						}
						yield* storage.delete(key)
						yield* recoverResourceCreation.cancel(key)
						const owned = yield* binding
						const current = owned?.resource
						if (receipt !== undefined && current?.receipt?.id === receipt.id) {
							// Recovery committed this receipt while the original POST was in flight.
							return current.nonce === nonce ? (owned?.channel ?? null) : null
						}

						const now = yield* Clock.currentTimeMillis
						const approved =
							receipt !== undefined &&
							Date.parse(receipt.expiresAt) > now &&
							canActivateResourceRegistration(current, nonce, now)
						if (receipt !== undefined && !approved) {
							yield* queueResourceCleanup(
								attempt.binding,
								attempt.channel,
								attempt.registration,
								receipt,
							)
						}
						if (owned === undefined || current?.phase !== "pending" || current.nonce !== nonce) {
							return null
						}
						const phase = approved ? "registered" : "uncertain"
						const channel = { ...owned.channel, resource_state: phase } satisfies ChannelRecord
						yield* storage.put(BINDING, {
							...owned,
							channel,
							resource: { ...current, phase, ...(approved ? { receipt } : {}) },
						} satisfies Binding)
						if (approved) {
							yield* scheduleResourceRenewal(receipt, now)
						}
						return channel
					}),
				)
			})

			const lookupResourceCreation = Effect.fnUntraced(function* (key: string) {
				const attempt = yield* storage.get<ResourceCreation>(key)
				if (attempt === undefined) {
					return
				}
				const { binding: scope, channel, registration, plan } = attempt
				const request = yield* resourcePlan(
					scope,
					channel,
					registration,
					plan.nowMs,
					plan.expiresAt,
				)
				const outcome = yield* vault.resource.discover(
					scope,
					channel.type,
					request,
					`channel:${channel.id}:find-resource:${registration.nonce}`,
				)
				const now = yield* Clock.currentTimeMillis
				if (
					outcome.status === "registered" ||
					outcome.status === "ended" ||
					now >= registration.deadline
				) {
					yield* finishResourceCreation(
						attempt,
						outcome.status === "registered" ? outcome.receipt : undefined,
						true,
					)
					return
				}
				yield* storage.transaction(
					Effect.gen(function* () {
						if ((yield* storage.get(key)) === undefined) {
							return
						}
						const status = yield* recoverResourceCreation.getStatus(key)
						yield* recoverResourceCreation.schedule(key, {
							at: Math.min(registration.deadline, now + RESOURCE_RECOVERY_INTERVAL_MS),
							payload: key,
							progress: (status?.progress ?? 0) + 1,
						})
					}),
				)
			})

			const recoverResourceCreation: Callback.Callback<string> = yield* Callback.makeCallback(
				"recoverResourceChannelCreation",
				(key: string) => Effect.orDie(lookupResourceCreation(key)),
			)

			const sendResourceCreation = Effect.fnUntraced(function* (
				owned: Binding,
				registration: ManagedResourceRegistration,
				plan: ChannelResourceSubscriptionInput,
			) {
				const { channel } = owned
				const outcome = yield* vault.resource.subscription(
					owned,
					channel.type,
					plan,
					{ action: "create" },
					`channel:${channel.id}:register-resource:${registration.nonce}`,
				)
				if (outcome.status === "registered" || outcome.status === "ended") {
					return yield* finishResourceCreation(
						{ binding: owned, channel, registration },
						outcome.status === "registered" ? outcome.receipt : undefined,
						false,
					)
				}
				const latest = yield* binding
				return latest?.resource?.nonce === registration.nonce ? latest.channel : null
			})

			interface ResourceRecreation {
				readonly receipt: ResourceSubscriptionReceipt
				readonly retries: number
			}
			const scheduleResourceRecreation = Effect.fnUntraced(function* (
				receipt: ResourceSubscriptionReceipt,
				retries: number,
			) {
				if (retries < 8) {
					yield* recreateResource.schedule(receipt.id, {
						after: retries === 0 ? "1 second" : "15 seconds",
						payload: { receipt, retries },
						progress: retries + 1,
					})
				}
			})

			const prepareResourceRecreation = Effect.fnUntraced(function* ({
				receipt,
				retries,
			}: ResourceRecreation) {
				const owned = yield* binding
				const old = owned?.resource
				if (
					owned === undefined ||
					old?.receipt?.id !== receipt.id ||
					old.receipt.expiresAt !== receipt.expiresAt
				) {
					return
				}
				const { channel } = owned
				const limits = channelResourceSubscriptionLifetime(channel.type)
				if (limits === null) {
					return
				}
				const now = yield* Clock.currentTimeMillis
				const previous = yield* resourcePlan(owned, channel, old, now, resourceExpiry(limits, now))
				const checked = yield* vault.resource.subscription(
					owned,
					channel.type,
					previous,
					{ action: "confirm", id: receipt.id },
					`channel:${channel.id}:verify-removed-resource:${receipt.id}`,
				)
				if (checked.status !== "absent") {
					if (checked.status !== "ended") {
						yield* scheduleResourceRecreation(receipt, retries + 1)
					}
					return
				}

				const actor = yield* vault.resource.identity(
					owned,
					channel.type,
					`channel:${channel.id}:recreate-resource-identity`,
					owned.authorization,
				)
				if (actor?.identity !== channel.bot_user_id) {
					return
				}
				const nextNow = yield* Clock.currentTimeMillis
				const expiresAt = resourceExpiry(limits, nextNow)
				const nonce = yield* newWebhookSecretSalt(random)
				const token = yield* newWebhookSecretSalt(random)
				const callbacks = {
					callback: new URL(`${channel.path}/delivery/${nonce}`, old.callbacks.callback).href,
					lifecycleCallback: new URL(
						`${channel.path}/lifecycle/${nonce}`,
						old.callbacks.lifecycleCallback,
					).href,
				}
				const registration: ManagedResourceRegistration = {
					callbacks,
					nonce,
					phase: "pending",
					deadline: nextNow + RESOURCE_SETUP_WINDOW_MS,
					config: old.config,
				}
				const plan = {
					...callbacks,
					inputs: old.config.inputs,
					nonce,
					nowMs: nextNow,
					expiresAt,
					sender: actor.identity,
					token,
				}
				if (createChannelResourceSubscription(channel.type, plan) === null) {
					return
				}
				const replacement: Binding = {
					...owned,
					channel: { ...channel, resource_state: "pending" },
					sealed: yield* secrets.seal(channel.id, token),
					resource: registration,
				}
				const claimed = yield* storage.transaction(
					Effect.gen(function* () {
						const current = (yield* binding)?.resource
						if (
							current?.nonce !== old.nonce ||
							current.receipt?.id !== receipt.id ||
							current.receipt.expiresAt !== receipt.expiresAt
						) {
							return false
						}
						yield* storeResourceCreation(replacement, registration, { nowMs: nextNow, expiresAt })
						return true
					}),
				)
				return claimed ? { replacement, registration, plan } : undefined
			})

			const recreateResource: Callback.Callback<ResourceRecreation> = yield* Callback.makeCallback(
				"recreateResourceChannel",
				(job: ResourceRecreation) =>
					Effect.orDie(
						Effect.gen(function* () {
							const attempt = yield* hold.withPermits(1)(prepareResourceRecreation(job))
							if (
								attempt !== undefined &&
								(yield* binding)?.resource?.nonce === attempt.registration.nonce
							) {
								yield* sendResourceCreation(attempt.replacement, attempt.registration, attempt.plan)
							}
						}),
					),
			)

			const createResource = Effect.fnUntraced(function* (
				id: string,
				input: ChannelInput,
				secret: string,
				workspaceId: WorkspaceId,
				verificationToken: string | undefined,
				origin: string | undefined,
				nonce: string | undefined,
			) {
				const config = input.resource_subscription
				const registration = channelResourceSubscriptionLifetime(input.type)
				const targets =
					config === undefined
						? null
						: channelResourceSubscriptionDestinations(input.type, config.inputs)
				if (
					config === undefined ||
					registration === null ||
					targets === null ||
					origin === undefined ||
					nonce === undefined ||
					input.options !== undefined ||
					verificationToken !== undefined ||
					input.application_id !== undefined ||
					input.team_id !== undefined ||
					input.identity_id !== undefined ||
					input.recipient !== undefined ||
					input.space !== undefined
				) {
					return "invalid_resource_coordinates" as const
				}
				if ((yield* target(input, workspaceId)) === null) {
					return null
				}
				const scope = { workspaceId, credential: input.credential }
				const identity = yield* vault.resource.setup(
					scope,
					input.type,
					targets,
					`channel:${id}:resource-identity`,
				)
				if (identity === null) {
					return "invalid_credential" as const
				}

				const path = `/v1/incoming/${id}`
				const callbacks = {
					callback: new URL(`${path}/delivery/${nonce}`, origin).href,
					lifecycleCallback: new URL(`${path}/lifecycle/${nonce}`, origin).href,
				}
				const nowMs = yield* Clock.currentTimeMillis
				const expiresAt = resourceExpiry(registration, nowMs)
				const plan = {
					...callbacks,
					inputs: config.inputs,
					nonce,
					nowMs,
					expiresAt,
					sender: identity.identity,
					token: secret,
				}
				if (createChannelResourceSubscription(input.type, plan) === null) {
					return "invalid_resource_coordinates" as const
				}
				const resource = {
					phase: "pending",
					nonce,
					deadline: nowMs + RESOURCE_SETUP_WINDOW_MS,
					callbacks,
					config,
				} as const
				const channel: BoundChannel = {
					credential: input.credential,
					id,
					type: input.type,
					agent_id: input.agent_id,
					environment_id: input.environment_id,
					...channelPolicy(input),
					bot_user_id: identity.identity,
					path,
					resource_state: "pending",
				}
				const authorization = { ...scope, authorization: identity.authorization }
				const pendingBinding = {
					...authorization,
					channel,
					resource,
					sealed: yield* secrets.seal(id, secret),
					...channelSessions(input),
				} satisfies Binding
				const started = yield* storage.transaction(
					Effect.gen(function* () {
						if ((yield* binding) !== undefined || (yield* storage.get(REVOKED)) !== undefined) {
							return false
						}
						yield* storeResourceCreation(pendingBinding, resource, { nowMs, expiresAt })
						return true
					}),
				)
				if (!started) {
					return null
				}
				return yield* sendResourceCreation(pendingBinding, resource, plan)
			})

			const createTokenChannel = Effect.fnUntraced(function* (
				id: string,
				input: ChannelInput,
				secret: string,
				workspaceId: WorkspaceId,
				verificationToken: string | undefined,
				replySigningSecret: string | undefined,
			): Effect.fn.Return<CreateChannelResult> {
				if (
					input.application_id !== undefined ||
					input.team_id !== undefined ||
					input.identity_id !== undefined ||
					input.recipient !== undefined ||
					input.space === undefined
				) {
					return "invalid_coordinates"
				}
				if (input.options !== undefined) {
					return "invalid_custom_options"
				}
				if (verificationToken !== undefined) {
					return "invalid_verification_token"
				}
				if (replySigningSecret !== undefined) {
					return "invalid_reply_signing_secret"
				}
				const grant = yield* Effect.promise(() => tokenGrant(input.type, input.settings))
				const audience =
					grant === null || grant.audience === null ? undefined : input.settings?.[grant.audience]
				if (
					grant === null ||
					(audience !== undefined &&
						(!isBotUser(audience) ||
							(catalogChannel(input.type)?.surface.route === undefined &&
								input.space !== audience)))
				) {
					return "invalid_settings"
				}
				if ((yield* target(input, workspaceId)) === null) {
					return null
				}
				const scope = { workspaceId, credential: input.credential }
				const signer = yield* vault.tokenSigner(scope, grant.tokenUrl)
				const botUser =
					signer?.type === "client_secret" && grant.type === "client_credentials"
						? signer.clientId
						: signer?.type === "jwt_bearer" && grant.type === "jwt_bearer"
							? audience
							: undefined
				if (botUser === undefined || !isBotUser(botUser)) {
					return "invalid_credential"
				}
				const now = yield* Clock.currentTimeMillis
				const minted = yield* vault.call(scope, tokenRequest(grant, botUser), `channel:${id}:check`)
				const read =
					minted === null ? null : yield* Effect.promise(() => readBearer(minted.response, now))
				if (minted === null || read === null) {
					return "invalid_credential"
				}
				const channel: BoundChannel = {
					credential: input.credential,
					id,
					type: input.type,
					agent_id: input.agent_id,
					environment_id: input.environment_id,
					space: input.space,
					...channelPolicy(input),
					...(input.settings === undefined ? {} : { settings: input.settings }),
					bot_user_id: botUser,
					path: `/v1/incoming/${id}`,
				}
				const inserted = yield* insert({
					channel,
					workspaceId,
					credential: input.credential,
					authorization: minted.authorization,
					sealed: yield* secrets.seal(id, secret),
					...channelSessions(input),
				})
				if (!inserted) {
					return null
				}
				bearer = { ...read, authorization: minted.authorization }
				return channel
			})

			const createDiscordChannel = Effect.fnUntraced(function* (
				id: string,
				input: ChannelInput,
				publicKey: string,
				workspaceId: WorkspaceId,
				verificationToken: string | undefined,
				replySigningSecret: string | undefined,
			): Effect.fn.Return<CreateChannelResult> {
				const { space } = input
				const namedKey = input.generated_secret === true ? undefined : publicKey
				if (
					input.application_id !== undefined ||
					input.team_id !== undefined ||
					input.identity_id !== undefined ||
					input.recipient !== undefined ||
					input.resource_subscription !== undefined ||
					(space !== undefined && !isDiscordId(space))
				) {
					return "invalid_coordinates"
				}
				if (input.settings !== undefined) {
					return "invalid_settings"
				}
				if (input.options !== undefined) {
					return "invalid_custom_options"
				}
				if (verificationToken !== undefined) {
					return "invalid_verification_token"
				}
				if (replySigningSecret !== undefined) {
					return "invalid_reply_signing_secret"
				}
				if (namedKey !== undefined && !isDiscordPublicKey(namedKey)) {
					return "invalid_public_key"
				}
				if ((yield* target(input, workspaceId)) === null) {
					return null
				}
				const checked = yield* vault.call(
					{ workspaceId, credential: input.credential },
					discordApplicationRequest(),
					`channel:${id}:check`,
					undefined,
					DISCORD_APPLICATION_LIMIT,
				)
				const application =
					checked === null
						? null
						: yield* Effect.promise(() => readDiscordApplication(checked.response, space, namedKey))
				if (checked === null || application === null) {
					return "invalid_credential"
				}
				if (!isDiscordId(application.id) || !isDiscordPublicKey(application.publicKey)) {
					return "invalid_public_key"
				}
				const channel: BoundChannel = {
					credential: input.credential,
					id,
					type: input.type,
					agent_id: input.agent_id,
					environment_id: input.environment_id,
					space: application.id,
					...channelPolicy(input),
					bot_user_id: application.botUser,
					path: `/v1/incoming/${id}`,
				}
				const owned: Binding = {
					channel,
					workspaceId,
					credential: input.credential,
					authorization: checked.authorization,
					sealed: yield* secrets.seal(id, application.publicKey),
					...channelSessions(input),
				}
				if (!(yield* insert(owned))) {
					return null
				}
				const plan = channelRegistration(input.type)
				if (plan === null || subscription === null) {
					return channel
				}
				// Discord sends a signed PING to the address while it is being set, so the channel is
				// bound with its public key before the vendor is pointed at it.
				const registration = yield* registerWebhook(
					id,
					input.type,
					{ workspaceId, credential: input.credential },
					plan.events,
					application.publicKey,
				)
				const registered = { ...channel, registration }
				yield* storage.transaction(
					Effect.gen(function* () {
						const current = yield* binding
						if (current?.channel.id === id) {
							yield* storage.put(BINDING, { ...current, channel: registered })
						}
					}),
				)
				return registered
			})

			const create = Effect.fnUntraced(function* (
				id: string,
				input: ChannelInput,
				secret: string,
				workspaceId: WorkspaceId,
				verificationToken: string | undefined,
				formOrigin: string | undefined,
				resourceNonce: string | undefined,
				replySigningSecret: string | undefined,
			) {
				if (input.type === "discord") {
					return yield* createDiscordChannel(
						id,
						input,
						secret,
						workspaceId,
						verificationToken,
						replySigningSecret,
					)
				}
				if (tokenChannel(input.type) !== undefined && input.resource_subscription === undefined) {
					return yield* createTokenChannel(
						id,
						input,
						secret,
						workspaceId,
						verificationToken,
						replySigningSecret,
					)
				}
				if (input.settings !== undefined) {
					return "invalid_settings" as const
				}
				if (input.resource_subscription !== undefined) {
					if (replySigningSecret !== undefined) {
						return "invalid_reply_signing_secret" as const
					}
					return yield* createResource(
						id,
						input,
						secret,
						workspaceId,
						verificationToken,
						formOrigin,
						resourceNonce,
					)
				}
				const plan = channelRegistration(input.type)
				if (input.generated_secret === true && plan?.secret !== "generated") {
					return "unsupported_channel" as const
				}
				if (input.generated_secret === true && subscription === null) {
					return "registration_unavailable" as const
				}
				// A channel that verifies with the secret it was given is registered when the deployment can.
				const registers =
					plan !== null && (plan.secret === "generated" || subscription !== null)
						? plan.events
						: undefined
				const { application_id, team_id, identity_id } = input
				const surface = catalogChannel(input.type)?.surface
				const shared = surface?.shared_conversation !== undefined
				// The bot check of a private conversation channel reads the installation it answers for.
				const readsIdentity =
					identity_id === undefined &&
					application_id === undefined &&
					team_id === undefined &&
					input.recipient === undefined &&
					input.space === undefined &&
					channelReadsIdentity(input.type)
				const named = identity_id !== undefined || readsIdentity
				const learnsApplication = input.learns_application === true && application_id === undefined
				// The credential check reads the team; only the application ID is not in its answer.
				if (
					identity_id === undefined
						? application_id === undefined && !readsIdentity && !learnsApplication
						: application_id !== undefined || team_id !== undefined || learnsApplication
				) {
					return "invalid_coordinates" as const
				}
				const { options } = input
				const custom = options === undefined ? undefined : customChannel(options)
				const form = formAddress(input)
				const formTransport = formMessageTransport(input.type)
				if (
					(input.recipient !== undefined || formTransport !== null) &&
					(form === null || formTransport === null || formOrigin === undefined)
				) {
					return "invalid_form_coordinates" as const
				}
				if (input.type === "custom") {
					if (custom === undefined) {
						return "invalid_custom_options" as const
					}
					if (identity_id === undefined) {
						return "invalid_coordinates" as const
					}
				} else {
					if (options !== undefined) {
						return "invalid_custom_options" as const
					}
					const supported =
						formTransport !== null ||
						(!named
							? signedDirectChannel(input.type)
							: shared ||
								surface?.private_conversation_check !== undefined ||
								surface?.signed_conversation !== undefined)
					if (!supported) {
						return "unsupported_channel" as const
					}
				}
				const sharedThread = input.space
				if ((shared && identity_id !== undefined) !== (sharedThread !== undefined)) {
					return "invalid_coordinates" as const
				}
				if (
					channelRequiresVerificationToken(input.type) !== (verificationToken !== undefined) ||
					verificationToken === secret
				) {
					return "invalid_verification_token" as const
				}
				if (replySigningSecret !== undefined) {
					const outgoing = canonicalStandardKey(replySigningSecret)
					const incoming = canonicalStandardKey(secret)
					if (
						custom === undefined ||
						options?.["verifier"] !== "standard_webhooks" ||
						outgoing === null ||
						incoming === null ||
						outgoing === incoming
					) {
						return "invalid_reply_signing_secret" as const
					}
				}
				if ((yield* target(input, workspaceId)) === null) {
					return null
				}
				const scope = { workspaceId, credential: input.credential }
				const checkId = `channel:${id}:check`
				const proof = yield* identity_id === undefined
					? readsIdentity
						? Effect.map(vault.checkPrivate(scope, input.type, undefined, checkId), (checked) =>
								checked !== null && isBotUser(checked.identity)
									? { ...checked, coordinates: { identity_id: checked.identity } }
									: null,
							)
						: Effect.map(vault.check(scope, input.type, checkId), (receipt) => {
								const team = receipt?.installation.team
								return receipt === null ||
									team === undefined ||
									!isTeam(team) ||
									(application_id === undefined && !learnsApplication) ||
									(team_id !== undefined && team_id !== team)
									? null
									: {
											identity: receipt.installation.botUser,
											authorization: receipt.authorization,
											coordinates: {
												...(application_id === undefined ? {} : { application_id }),
												team_id: team,
											},
										}
							})
					: Effect.map(
							form !== null
								? vault.checkForm(scope, input.type, form, checkId)
								: custom !== undefined
									? vault.checkCustom(
											scope,
											identity_id,
											custom.replyUrl,
											custom.source.reference.surfaces.channel?.reply.idempotency_key === true,
										)
									: sharedThread !== undefined
										? vault.checkShared(
												scope,
												input.type,
												{ identity: identity_id, space: sharedThread },
												checkId,
											)
										: vault.checkPrivate(scope, input.type, identity_id, checkId),
							(checked) => (checked === null ? null : { ...checked, coordinates: { identity_id } }),
						)
				if (proof === null) {
					return "invalid_credential" as const
				}
				const registration =
					registers === undefined
						? undefined
						: yield* registerWebhook(id, input.type, scope, registers, secret)
				const sealed = yield* secrets.seal(id, secret)
				const sealedVerificationToken =
					verificationToken === undefined
						? undefined
						: yield* secrets.seal(verificationTokenScope(id), verificationToken)
				const sealedReplySigningSecret =
					replySigningSecret === undefined
						? undefined
						: yield* secrets.seal(replySigningScope(id), replySigningSecret)
				const channel: BoundChannel = {
					credential: input.credential,
					id,
					type: input.type,
					agent_id: input.agent_id,
					environment_id: input.environment_id,
					...proof.coordinates,
					...(sharedThread === undefined ? {} : { space: sharedThread }),
					...channelPolicy(input),
					...(form === null
						? {}
						: {
								recipient: form.recipient,
								receiver_url: new URL(`/v1/incoming/${id}`, formOrigin).href,
							}),
					bot_user_id: proof.identity,
					path: `/v1/incoming/${id}`,
					...(registration === undefined ? {} : { registration }),
				}
				const owned: Binding = {
					channel,
					workspaceId,
					credential: input.credential,
					authorization: proof.authorization,
					sealed,
					...(options === undefined ? {} : { customOptions: options }),
					...(sealedVerificationToken === undefined ? {} : { sealedVerificationToken }),
					...(sealedReplySigningSecret === undefined ? {} : { sealedReplySigningSecret }),
					...channelSessions(input),
				}
				if (yield* insert(owned)) {
					return channel
				}
				yield* unregisterWebhook(owned)
				return null
			})
			const enqueue = Effect.fnUntraced(function* (
				incoming: Omit<DeliveryJob, "position">,
				retrySeconds?: number,
			) {
				const { deliveryId, thread } = incoming
				const sender = senderOf(incoming.sender)
				return yield* storage.transaction(
					Effect.gen(function* () {
						const owned = yield* binding
						if (owned === undefined) {
							return missing
						}
						const key = seenKey(deliveryId)
						if ((yield* storage.get(key)) !== undefined) {
							yield* record(owned.channel.id, "deduplicated", thread, sender)
							return accepted
						}
						const threadKey = queueKey(thread)
						const queue = (yield* storage.get<ThreadQueue>(threadKey)) ?? { head: 1, tail: 0 }
						const pending = (yield* storage.get<number>(PENDING)) ?? 0
						const position = queue.tail + 1
						if (pending >= MAX_PENDING || position - queue.head >= MAX_THREAD_PENDING) {
							yield* record(owned.channel.id, "failed", thread, { ...sender, reason: "queue_full" })
							return {
								status: 429,
								body: { error: "The channel has too many pending messages." },
							} satisfies ChannelReply
						}
						yield* storage.put(PENDING, pending + 1)
						yield* storage.put(threadKey, { ...queue, tail: position })
						yield* storage.put(key, true)
						yield* storage.put(jobKey(deliveryId), {
							...incoming,
							position,
						} satisfies DeliveryJob)
						yield* deliver.schedule(deliveryId, {
							after: "1 second",
							payload: deliveryId,
						})

						yield* forget.schedule(key, {
							after: retrySeconds === undefined ? "1 day" : Duration.seconds(retrySeconds),
							payload: key,
						})
						yield* record(owned.channel.id, "received", thread, sender)
						return accepted
					}),
				)
			})
			/** Reports a message over the text limit, once however often its platform delivers it. */
			const refuseLong = Effect.fnUntraced(function* (
				owned: Binding,
				{ deliveryId, thread, sender }: Pick<DeliveryJob, "deliveryId" | "thread" | "sender">,
				retrySeconds?: number,
			) {
				const key = seenKey(deliveryId)
				if ((yield* storage.get(key)) !== undefined) {
					yield* record(owned.channel.id, "deduplicated", thread, senderOf(sender))
					return
				}
				yield* reportFailure(owned, thread, deliveryId, "message_too_long", sender)
				yield* storage.put(key, true)
				yield* forget.schedule(key, {
					after: retrySeconds === undefined ? "1 day" : Duration.seconds(retrySeconds),
					payload: key,
				})
			})
			const releaseResource = (key: string) =>
				storage.transaction(
					Effect.gen(function* () {
						if ((yield* storage.get(key)) === undefined) {
							return
						}
						const pending = (yield* storage.get<number>(RESOURCE_PENDING)) ?? 1
						yield* storage.put(RESOURCE_PENDING, pending - 1)
						yield* storage.delete(key)
					}),
				)

			const loadResource = Effect.fnUntraced(function* (deliveryId: string) {
				const key = resourceKey(deliveryId)
				const job = yield* storage.get<ResourceDeliveryJob>(key)
				if (job === undefined) {
					return
				}
				const owned = yield* binding
				const now = yield* Clock.currentTimeMillis
				const registration = owned?.resource
				if (
					owned === undefined ||
					registration?.phase !== "registered" ||
					registration.receipt?.id !== job.subscriptionId ||
					Date.parse(registration.receipt.expiresAt) <= now ||
					now - job.receivedAt >= RESOURCE_MESSAGE_MAX_AGE_MS ||
					(yield* storage.get(seenKey(deliveryId))) !== undefined
				) {
					yield* releaseResource(key)
					return
				}
				const result = yield* vault.resource.read(
					owned,
					owned.channel.type,
					job.resourceId,
					{
						inputs: registration.config.inputs,
						sender: owned.channel.bot_user_id,
						nowMs: now,
						maxAgeMs: RESOURCE_MESSAGE_MAX_AGE_MS,
					},
					`channel:${owned.channel.id}:resource:${deliveryId}`,
				)
				if (result.status === "unavailable") {
					yield* reschedule(fetchResource, deliveryId, deliveryId)
					return
				}
				if (
					result.status === "ok" &&
					result.message !== null &&
					(yield* admitsSender(owned, result.message.sender))
				) {
					const message = {
						deliveryId,
						thread: job.resourceId,
						text: result.message.content,
						receivedAt: job.receivedAt,
						...senderOf(result.message.sender),
					}
					if (message.text.length > MAX_MESSAGE_TEXT_LENGTH) {
						yield* refuseLong(owned, message)
					} else if ((yield* enqueue(message)).status === 429) {
						yield* reschedule(fetchResource, deliveryId, deliveryId)
						return
					}
				}
				yield* releaseResource(key)
			})
			const fetchResource: Callback.Callback<string> = yield* Callback.makeCallback(
				"fetchChannelResource",
				(id: string) => Effect.orDie(hold.withPermits(1)(loadResource(id))),
			)

			const queueResource = Effect.fnUntraced(function* (
				owned: Binding,
				resourceId: string,
				subscriptionId: string,
				receivedAt: number,
			) {
				const deliveryId = yield* idempotentId(digest, "event", [owned.channel.id, resourceId])
				const key = resourceKey(deliveryId)
				return yield* storage.transaction(
					Effect.gen(function* () {
						const live = (yield* binding)?.resource
						if (live?.phase !== "registered" || live.receipt?.id !== subscriptionId) {
							return missing
						}
						if (
							(yield* storage.get(seenKey(deliveryId))) !== undefined ||
							(yield* storage.get(key)) !== undefined
						) {
							return resourceAccepted
						}
						const pending = (yield* storage.get<number>(RESOURCE_PENDING)) ?? 0
						if (pending >= MAX_RESOURCE_PENDING) {
							return resourceUnavailable
						}
						yield* storage.put(RESOURCE_PENDING, pending + 1)
						yield* storage.put(key, {
							resourceId,
							subscriptionId,
							receivedAt,
						} satisfies ResourceDeliveryJob)
						yield* fetchResource.schedule(deliveryId, { after: "1 second", payload: deliveryId })
						return resourceAccepted
					}),
				)
			})

			const receiveResource = Effect.fnUntraced(function* (url: string, encoded: string) {
				const owned = yield* binding
				const resource = owned?.resource
				if (owned === undefined || resource === undefined) {
					return missing
				}
				const decoded = Base64.decode(encoded)
				if (Result.isFailure(decoded) || decoded.success.byteLength > MAX_INBOUND_BYTES) {
					return { status: 413, body: { error: "Body is too large." } } satisfies ChannelReply
				}
				const now = yield* Clock.currentTimeMillis
				if (canActivateResourceRegistration(resource, resource.nonce, now)) {
					if (
						decoded.success.byteLength !== 0 &&
						(url === resource.callbacks.callback || url === resource.callbacks.lifecycleCallback)
					) {
						return resourceUnavailable
					}
					const challenge = channelResourceValidation(
						owned.channel.type,
						{ method: "POST", url, body: decoded.success },
						{ ...resource.callbacks, nonce: resource.nonce },
					)
					return challenge === null
						? missing
						: ({
								status: challenge.status,
								text: challenge.body,
								headers: challenge.headers,
							} satisfies ChannelReply)
				}
				if (
					resource.phase !== "registered" ||
					resource.receipt === undefined ||
					Date.parse(resource.receipt.expiresAt) <= now
				) {
					return missing
				}
				const lifecycle = url === resource.callbacks.lifecycleCallback
				if (
					(!lifecycle && url !== resource.callbacks.callback) ||
					decoded.success.byteLength === 0
				) {
					return missing
				}
				const receipt = resource.receipt
				const subscription = receipt.id
				const token = yield* secrets.open(owned.channel.id, owned.sealed)
				if (lifecycle) {
					const intents = yield* Effect.promise(() =>
						channelResourceLifecycle(owned.channel.type, decoded.success, {
							inputs: resource.config.inputs,
							tenant: resource.config.tenant,
							subscription,
							secret: token,
						}),
					)
					if (intents.length === 0) {
						return unauthorized
					}
					yield* storage.transaction(
						Effect.gen(function* () {
							const latest = (yield* binding)?.resource
							if (
								latest?.receipt?.id !== subscription ||
								latest.receipt.expiresAt !== receipt.expiresAt
							) {
								return
							}
							if (intents.includes("recreate")) {
								if ((yield* recreateResource.getStatus(receipt.id)) === undefined) {
									yield* scheduleResourceRecreation(receipt, 0)
								}
							} else if (
								intents.includes("renew") &&
								latest.renewal === undefined &&
								now - (latest.renewedAt ?? 0) >= RESOURCE_RENEWAL_DEDUP_MS
							) {
								yield* scheduleResourceRenewal(receipt, now, now + 1000, true)
							}
						}),
					)
					return intents.includes("resync") ? resourceUnavailable : resourceAccepted
				}
				const reads = yield* Effect.promise(() =>
					channelResourceRequests(owned.channel.type, decoded.success, {
						inputs: resource.config.inputs,
						tenant: resource.config.tenant,
						subscription,
						secret: token,
					}),
				)
				if (reads === null || reads.length === 0) {
					return unauthorized
				}
				for (const read of reads) {
					const queued = yield* queueResource(owned, read.id, subscription, now)
					if (queued.status !== 202) {
						return queued
					}
				}
				return resourceAccepted
			})

			const challenge = Effect.fnUntraced(function* (query: string) {
				const owned = yield* binding
				if (owned?.sealedVerificationToken === undefined) {
					return missing
				}
				const token = yield* secrets.open(
					verificationTokenScope(owned.channel.id),
					owned.sealedVerificationToken,
				)
				const result = yield* Effect.promise(() =>
					webhookHandshake(
						owned.channel.type,
						{
							method: "GET",
							query: new URLSearchParams(query),
							headers: new Headers(),
							body: new Uint8Array(),
						},
						[],
						{ challengeToken: token },
					),
				)
				if (result === null || !("respond" in result) || (yield* binding) === undefined) {
					return missing
				}
				return {
					status: result.respond.status,
					text: result.respond.body,
					headers: result.respond.headers,
				} satisfies ChannelReply
			})

			const customVerificationHeaders = Effect.map(binding, (owned) => {
				if (
					owned !== undefined &&
					(formAddress(owned.channel) !== null || tokenChannel(owned.channel.type) !== undefined)
				) {
					return webhookHeaders(owned.channel.type)
				}
				if (owned?.customOptions === undefined) {
					return []
				}
				const source = customChannel(owned.customOptions)
				return source === undefined ? [] : webhookHeaders(source.source)
			})

			// A pending channel holds no secret: it answers the vendor's URL check alone, so the app can be
			// made from its manifest, and refuses every other delivery before reading it further.
			const receivePending = Effect.fnUntraced(function* (encoded: string) {
				const pending = yield* storage.get<PendingChannel>(SETUP)
				if (pending === undefined) {
					return missing
				}
				const decoded = Base64.decode(encoded)
				if (Result.isFailure(decoded) || decoded.success.byteLength > MAX_INBOUND_BYTES) {
					return { status: 413, body: { error: "Body is too large." } } satisfies ChannelReply
				}
				const answer = pendingHandshake(pending.channel.type, decoded.success)
				return answer === null
					? pendingRefused
					: ({
							status: answer.status,
							text: answer.body,
							headers: answer.headers,
						} satisfies ChannelReply)
			})

			/** Binds the application of the first verified delivery to a channel finished without it. */
			const bindApplication = Effect.fnUntraced(function* (owned: Binding, applicationId: string) {
				const bound = yield* storage.transaction(
					Effect.gen(function* () {
						const current = yield* binding
						if (current?.channel.id !== owned.channel.id) {
							return undefined
						}
						if (current.channel.application_id !== undefined) {
							return current
						}
						const next: Binding = {
							...current,
							channel: { ...current.channel, application_id: applicationId },
						}
						yield* storage.put(BINDING, next)
						return next
					}),
				)
				return bound ?? owned
			})

			const receive = Effect.fnUntraced(function* (
				headers: Readonly<Record<string, string>>,
				encoded: string,
			) {
				let owned = yield* binding
				if (owned === undefined) {
					return yield* receivePending(encoded)
				}
				if (owned.resource !== undefined) {
					return missing
				}
				const source = channelSource(owned)
				if (source === undefined) {
					return missing
				}
				const decoded = Base64.decode(encoded)
				if (Result.isFailure(decoded) || decoded.success.byteLength > MAX_INBOUND_BYTES) {
					return { status: 413, body: { error: "Body is too large." } } satisfies ChannelReply
				}
				const now = yield* Clock.currentTimeMillis
				const request = { body: decoded.success, headers: new Headers(headers) }
				const secret = yield* secrets.open(owned.channel.id, owned.sealed)
				if (owned.channel.type === "discord") {
					const interaction = yield* Effect.promise(() =>
						readDiscordInteraction(request.body, request.headers, secret, now),
					)
					if (interaction === null) {
						return unauthorized
					}
					if (interaction.kind === "ping") {
						return discordPong
					}
					if (interaction.kind === "message" && interaction.pressed) {
						const pressed = yield* Effect.promise(() =>
							receiveDiscordInteraction(request, secret, now),
						)
						if (
							pressed?.kind === "action" &&
							pressed.action.route === owned.channel.space &&
							readActionId(pressed.action.action) !== null
						) {
							const { action } = pressed
							const thread = yield* secrets.seal(
								discordTokenScope(owned.channel.id),
								action.thread ?? "",
							)
							yield* admitPress(owned, action, { ...pressAddress(action), thread }, now)
							return {
								status: 200,
								text: action.acknowledgement,
								headers: { "content-type": "application/json" },
							} satisfies ChannelReply
						}
					}
					if (
						interaction.kind === "unsupported" ||
						interaction.applicationId !== owned.channel.space ||
						!(yield* admitsSender(owned, interaction.sender))
					) {
						return discordRefusal("This interaction is not supported.")
					}
					if (interaction.text.length > MAX_MESSAGE_TEXT_LENGTH) {
						yield* refuseLong(owned, {
							deliveryId: interaction.id,
							thread: interaction.channelId,
							...senderOf(interaction.sender),
						})
						return discordRefusal(
							"That message is too long for me to read. You can send a shorter one.",
						)
					}
					const admitted = yield* enqueue({
						deliveryId: interaction.id,
						thread: interaction.channelId,
						text: interaction.text,
						receivedAt: Math.min(now, interaction.signedAt),
						kind: interaction.conversation,
						...senderOf(interaction.sender),
						address: {
							space: interaction.channelId,
							thread: yield* secrets.seal(discordTokenScope(owned.channel.id), interaction.token),
							route: interaction.applicationId,
						},
					})
					return admitted.status === 200
						? discordDeferred
						: admitted.status === 429
							? discordRefusal("The agent has too many pending messages. Try again shortly.")
							: admitted
				}
				const address = formAddress(owned.channel)
				if (address !== null && owned.channel.receiver_url !== undefined) {
					const transport = formMessageTransport(source)
					if (transport === null) {
						return missing
					}
					const receiverUrl = owned.channel.receiver_url
					const prepared = yield* Effect.promise(() =>
						prepareFormMessageLookup(source, request, secret, { ...address, receiverUrl }),
					)
					if (prepared === null) {
						return unauthorized
					}
					const deliveryId = yield* idempotentId(digest, "event", [
						owned.channel.id,
						prepared.resourceId,
					])
					if ((yield* storage.get(seenKey(deliveryId))) !== undefined) {
						return transport.acknowledgement
					}
					const result = yield* vault.readForm(
						owned,
						source,
						prepared,
						{ ...address, nowMs: now, maxAgeMs: RESOURCE_MESSAGE_MAX_AGE_MS },
						`channel:${owned.channel.id}:message:${deliveryId}`,
					)
					if (result.status === "ended" || (yield* binding) === undefined) {
						return missing
					}
					if (result.status !== "ok") {
						return {
							status: 503,
							body: { error: "Message lookup is temporarily unavailable." },
						} satisfies ChannelReply
					}
					const { message } = result
					if (message === null || !(yield* admitsSender(owned, message.sender))) {
						return transport.acknowledgement
					}
					if (message.text.length > MAX_MESSAGE_TEXT_LENGTH) {
						yield* refuseLong(owned, {
							deliveryId,
							thread: message.sender,
							...senderOf(message.sender),
						})
						return transport.acknowledgement
					}
					const admitted = yield* enqueue({
						deliveryId,
						thread: message.sender,
						text: message.text,
						receivedAt: now,
						kind: "direct",
						...senderOf(message.sender),
					})
					return admitted.status === 200 ? transport.acknowledgement : admitted
				}
				const challenge = yield* Effect.promise(() =>
					webhookHandshake(source, { ...request, method: "POST" }, secret, {
						nowMs: now,
					}),
				)
				if (challenge !== null && "respond" in challenge) {
					if ((yield* binding) === undefined) {
						return missing
					}
					return {
						status: challenge.respond.status,
						text: challenge.respond.body,
						headers: challenge.respond.headers,
					} satisfies ChannelReply
				}
				const token = typeof source === "string" ? tokenChannel(source) : undefined
				let jwt: WebhookJwtOptions | undefined
				if (token !== undefined && typeof source === "string") {
					const kid =
						webhookHeaders(source)
							.map((name) => tokenKeyId(request.headers.get(name)))
							.find((id) => id !== null) ?? null
					const keySet = yield* keysFor(source, token.keys, now, kid)
					if (keySet === null) {
						return keysUnavailable
					}
					jwt = { audience: owned.channel.bot_user_id, keySet }
				}
				const deliveries = yield* Effect.promise(() =>
					receiveChannelDeliveries(source, request, secret, {
						nowMs: now,
						...(jwt === undefined ? {} : { jwt }),
					}),
				)
				if (deliveries === null) {
					return unauthorized
				}
				let queued = false
				let acknowledgement: string | undefined
				for (const received of deliveries) {
					const admission: ChannelDelivery["admission"] =
						received.admission ??
						(signedDirectChannel(owned.channel.type)
							? slackMentionAdmission(request.body)
							: undefined)
					const event: ChannelDelivery =
						admission === undefined ? received : { ...received, admission }
					for (const action of event.actions ?? []) {
						acknowledgement = action.acknowledgement ?? acknowledgement
						if (yield* admitPress(owned, action, pressAddress(action), now)) {
							queued = true
						}
					}
					for (const message of event.messages) {
						const admits = yield* admitsSender(owned, message.sender)
						const proven = deliveryRoute(owned.channel, source, event, message)
						const code = message.kind === "direct" ? typedPairingCode(message.text) : null
						if (
							proven !== null &&
							code !== null &&
							isSender(message.sender) &&
							(admits || owned.channel.senders?.type === "linked")
						) {
							const pairing = yield* pairSender(
								owned,
								message.sender,
								code,
								{ ...proven, deliveryId: yield* messageDeliveryId(owned, proven) },
								now,
							)
							if (pairing !== "unread") {
								queued ||= pairing === "taken"
								continue
							}
						}
						yield* endShownCodes(owned.channel.id, message.text)
						let route = admits ? proven : null
						if (
							route !== null &&
							owned.channel.application_id === undefined &&
							event.admission !== undefined
						) {
							owned = yield* bindApplication(owned, event.admission.appId)
							// Another delivery may have bound a different application first.
							if (owned.channel.application_id !== event.admission.appId) {
								route = null
							}
						}
						if (route === null) {
							yield* record(owned.channel.id, "ignored", undefined, {
								...senderOf(message.sender),
								reason: admits ? "not_covered" : "sender_not_admitted",
							})
							continue
						}
						if (message.text.length > MAX_MESSAGE_TEXT_LENGTH) {
							yield* refuseLong(
								owned,
								{
									deliveryId: yield* messageDeliveryId(owned, route),
									thread: route.thread,
									...senderOf(message.sender),
								},
								route.retrySeconds,
							)
							continue
						}
						const file =
							token === undefined
								? channelImage(owned.channel.type, message.files ?? [])
								: undefined
						const documents =
							token === undefined
								? channelDocuments(owned.channel.type, message.files ?? [], file)
								: []
						const undelivered = undeliveredAttachments(message.files ?? [], file, documents)
						if (
							file === undefined &&
							message.text === "" &&
							undelivered.length === 0 &&
							documents.length === 0
						) {
							continue
						}
						const text = [
							file === undefined ? message.text : message.text.replaceAll(file.url, "[attachment]"),
							...undelivered,
						]
							.filter((line) => line !== "")
							.join("\n")
						const result = yield* enqueue(
							{
								deliveryId: yield* messageDeliveryId(owned, route),
								thread: route.thread,
								text,
								receivedAt: now,
								kind: message.kind,
								...senderOf(message.sender),
								...(file === undefined ? {} : { file }),
								...(documents.length === 0 ? {} : { documents }),
								address: route.address,
								messageId: message.id,
							},
							route.retrySeconds,
						)
						if (result.status !== 200) {
							return result
						}
						queued = true
					}
				}
				if (acknowledgement !== undefined) {
					return {
						status: 200,
						text: acknowledgement,
						headers: { "content-type": "application/json" },
					} satisfies ChannelReply
				}
				return queued ? accepted : ignored
			})

			const conversations = Effect.fnUntraced(function* (
				workspace: WorkspaceId,
				after: string | undefined,
				limit: number,
				sender: string | undefined,
			) {
				const owned = yield* binding
				if (owned?.workspaceId !== workspace) {
					return null
				}
				const rows: Array<Conversation> = []
				let cursor = after
				for (;;) {
					const size = sender === undefined ? limit + 1 : SENDER_SCAN
					const listed = yield* storage.list<Conversation>({
						prefix: CONVERSATION,
						...(cursor === undefined ? {} : { startAfter: conversationKey(cursor) }),
						limit: size,
					})
					const batch = [...listed.values()]
					rows.push(...batch.filter((row) => sender === undefined || row.sender === sender))
					cursor = batch.at(-1)?.id
					if (sender === undefined || batch.length < size || rows.length > limit) {
						break
					}
				}
				const page = rows.slice(0, limit)
				return {
					data: page.map(({ id, kind, session, lastActivityAt, address, ...row }) => ({
						id,
						kind,
						session_id: session,
						last_activity_at: lastActivityAt,
						...senderOf(row.sender),
						...(address === undefined ? {} : { space: address.space }),
					})),
					next: rows.length > limit ? (page.at(-1)?.id ?? null) : null,
				} satisfies ConversationPage
			})

			const createIdentity = Effect.fnUntraced(function* (
				workspace: WorkspaceId,
				sender: string,
				vaultIds: ReadonlyArray<VaultId>,
			) {
				const owned = yield* binding
				if (owned?.workspaceId !== workspace) {
					return null
				}
				const inactive = yield* inactiveVault(workspace, vaultIds)
				if (inactive !== null) {
					return { inactive_vault: inactive }
				}
				const identity: ChannelIdentity = {
					id: yield* identityIdOf(digest, owned.channel.id, sender),
					sender,
					vaultIds: [...new Set(vaultIds)],
					createdAt: yield* Clock.currentTimeMillis,
				}
				const outcome = yield* storage.transaction(
					Effect.gen(function* () {
						const key = identityKey(identity.id)
						if ((yield* binding) === undefined) {
							return null
						}
						if ((yield* storage.get(key)) !== undefined) {
							return "conflict" as const
						}
						yield* storage.put(key, identity)
						return identity
					}),
				)
				if (outcome === identity) {
					yield* reportIdentity(workspace, owned.channel.id, identity.id, identity.createdAt)
				}
				return outcome
			})

			const createPairingCode = Effect.fnUntraced(function* (
				workspace: WorkspaceId,
				vaultIds: ReadonlyArray<VaultId>,
				createdBy: string,
				expiresInSeconds: number = DEFAULT_PAIRING_SECONDS,
			) {
				const owned = yield* binding
				if (owned?.workspaceId !== workspace) {
					return null
				}
				if (!vouchesForSender(owned.channel.type)) {
					return "unvouched" as const
				}
				if (owned.channel.sender_vaults !== undefined) {
					return "sender_vaults" as const
				}
				const inactive = yield* inactiveVault(workspace, vaultIds)
				if (inactive !== null) {
					return { inactive_vault: inactive }
				}
				const code = yield* makePairingCode(random)
				const key = yield* pairingOfferKey(digest, owned.channel.id, code)
				const now = yield* Clock.currentTimeMillis
				const expiresAt = now + expiresInSeconds * 1000
				return yield* storage.transaction(
					Effect.gen(function* () {
						if ((yield* binding) === undefined) {
							return null
						}
						const live = yield* storage.list({ prefix: PAIRING_OFFER })
						if (live.size >= MAX_LIVE_PAIRING_CODES) {
							return "too_many" as const
						}
						yield* storage.put(key, {
							vaultIds: [...new Set(vaultIds)],
							expiresAt,
							createdBy,
						} satisfies PairingOffer)
						yield* forget.schedule(key, {
							after: Duration.seconds(expiresInSeconds),
							payload: key,
						})
						return { code: shownPairingCode(code), expiresAt } satisfies CreatedPairingCode
					}),
				)
			})

			const identities = Effect.fnUntraced(function* (
				workspace: WorkspaceId,
				after: string | undefined,
				limit: number,
			) {
				if ((yield* binding)?.workspaceId !== workspace) {
					return null
				}
				const listed = yield* storage.list<ChannelIdentity>({
					prefix: IDENTITY,
					...(after === undefined ? {} : { startAfter: identityKey(after) }),
					limit: limit + 1,
				})
				const rows = [...listed.values()]
				const page = rows.slice(0, limit)
				return {
					data: page,
					next: rows.length > limit ? (page.at(-1)?.id ?? null) : null,
				} satisfies IdentityPage
			})

			const identity = Effect.fnUntraced(function* (workspace: WorkspaceId, identityId: string) {
				return (yield* binding)?.workspaceId === workspace
					? ((yield* storage.get<ChannelIdentity>(identityKey(identityId))) ?? null)
					: null
			})

			const deleteIdentity = Effect.fnUntraced(function* (
				workspace: WorkspaceId,
				identityId: string,
			) {
				if ((yield* binding)?.workspaceId !== workspace) {
					return false
				}
				return yield* storage.transaction(
					Effect.gen(function* () {
						const key = identityKey(identityId)
						if ((yield* storage.get(key)) === undefined) {
							return false
						}
						yield* storage.delete(key)
						return true
					}),
				)
			})

			const expirePending: Callback.Callback<string> = yield* Callback.makeCallback(
				"expirePendingChannel",
				(workspace: string) =>
					Effect.orDie(
						hold.withPermits(1)(
							storage.transaction(
								Effect.gen(function* () {
									if ((yield* storage.get<PendingChannel>(SETUP))?.workspaceId !== workspace) {
										return
									}
									yield* storage.delete(SETUP)
									yield* storage.put(REVOKED, workspace)
								}),
							),
						),
					),
			)

			const createPending = Effect.fnUntraced(function* (
				id: string,
				input: PendingInput,
				workspaceId: WorkspaceId,
			) {
				if ((yield* target(input, workspaceId)) === null) {
					return null
				}
				const expiresAt = (yield* Clock.currentTimeMillis) + Duration.toMillis(pendingWindow)
				const channel: ChannelRecord = {
					credential: null,
					id,
					type: input.type,
					agent_id: input.agent_id,
					environment_id: input.environment_id,
					...channelPolicy(input),
					path: `/v1/incoming/${id}`,
					registration: {
						status: "pending",
						detail: `Finish the channel with its credential and signing secret by ${DateTime.formatIso(DateTime.makeUnsafe(expiresAt))}, or it is deleted.`,
					},
				}
				const stored = yield* storage.transaction(
					Effect.gen(function* () {
						if (
							(yield* binding) !== undefined ||
							(yield* storage.get(SETUP)) !== undefined ||
							(yield* storage.get(REVOKED)) !== undefined
						) {
							return false
						}
						yield* storage.put(SETUP, {
							channel,
							workspaceId,
							input,
							expiresAt,
						} satisfies PendingChannel)
						return true
					}),
				)
				if (!stored) {
					return null
				}
				yield* expirePending.schedule(id, { at: expiresAt, payload: workspaceId })
				return channel
			})

			/** Changes a pending channel, or finishes it through create when given its credential and secret. */
			const updatePending = Effect.fnUntraced(function* (
				workspace: WorkspaceId,
				patch: ChannelPatch,
			): Effect.fn.Return<ChannelUpdate, Callback.CallbackError, RuntimeContext> {
				const pending = yield* storage.get<PendingChannel>(SETUP)
				if (pending?.workspaceId !== workspace) {
					return null
				}
				const { credential, signing_secret, application_id, team_id } = patch
				const finishing =
					credential !== undefined ||
					signing_secret !== undefined ||
					application_id !== undefined ||
					team_id !== undefined
				if (finishing && (credential === undefined || signing_secret === undefined)) {
					return "invalid_finish"
				}
				const policy = changedPolicy(pending.channel, patch)
				if (policy === null) {
					return "invalid_senders"
				}
				const input: PendingInput = {
					...withoutPolicy(pending.input),
					...(patch.agent_id === undefined ? {} : { agent_id: patch.agent_id }),
					...(patch.environment_id === undefined ? {} : { environment_id: patch.environment_id }),
					...policy,
				}
				if (credential === undefined || signing_secret === undefined) {
					if ((yield* target(input, workspace)) === null) {
						return "invalid_target"
					}
					const channel: ChannelRecord = {
						...withoutPolicy(pending.channel),
						credential: null,
						agent_id: input.agent_id,
						environment_id: input.environment_id,
						...policy,
					}
					return yield* storage.transaction(
						Effect.gen(function* () {
							const current = yield* storage.get<PendingChannel>(SETUP)
							if (current?.workspaceId !== workspace) {
								return null
							}
							yield* storage.put(SETUP, { ...current, channel, input } satisfies PendingChannel)
							return channel
						}),
					)
				}
				const id = pending.channel.id
				const created = yield* create(
					id,
					{
						...input,
						credential,
						...(application_id === undefined
							? { learns_application: true as const }
							: { application_id }),
						...(team_id === undefined ? {} : { team_id }),
					},
					signing_secret,
					workspace,
					undefined,
					undefined,
					undefined,
					undefined,
				)
				if (typeof created === "string") {
					return { refused: created, type: input.type }
				}
				if (created === null) {
					// Gone when it expired or was deleted meanwhile; otherwise its agent or environment is.
					return (yield* storage.get(SETUP)) === undefined ? null : "invalid_target"
				}
				yield* expirePending.cancel(id)
				return created
			})

			const update = Effect.fnUntraced(function* (
				workspace: WorkspaceId,
				patch: ChannelPatch,
			): Effect.fn.Return<ChannelUpdate, Callback.CallbackError, RuntimeContext> {
				const owned = yield* binding
				if (owned === undefined) {
					return yield* updatePending(workspace, patch)
				}
				if (owned.workspaceId !== workspace) {
					return null
				}
				if (
					patch.credential !== undefined ||
					patch.signing_secret !== undefined ||
					patch.application_id !== undefined ||
					patch.team_id !== undefined
				) {
					return "not_pending"
				}
				const policy = changedPolicy(owned.channel, patch)
				if (policy === null) {
					return "invalid_senders"
				}
				const channel: BoundChannel = {
					...Struct.omit(withoutPolicy(owned.channel), ["refused_agent_update"]),
					credential: owned.credential,
					...(patch.agent_id === undefined ? {} : { agent_id: patch.agent_id }),
					...(patch.environment_id === undefined ? {} : { environment_id: patch.environment_id }),
					...policy,
				}
				if (
					(channel.agent_id !== owned.channel.agent_id ||
						channel.environment_id !== owned.channel.environment_id) &&
					(yield* target(channel, workspace)) === null
				) {
					return "invalid_target"
				}
				return yield* storage.transaction(
					Effect.gen(function* () {
						const current = yield* binding
						if (current?.workspaceId !== workspace) {
							return null
						}
						const { connectOrigin, ...rest } = current
						const linksFrom = connectOrigin ?? patch.api_origin ?? current.apiOrigin
						const refused = current.channel.refused_agent_update
						const updated: BoundChannel =
							refused === undefined ||
							channel.agent_updates !== "follow" ||
							channel.agent_id !== current.channel.agent_id
								? channel
								: { ...channel, refused_agent_update: refused }
						yield* storage.put(BINDING, {
							...rest,
							channel: updated,
							...(patch.api_origin === undefined ? {} : { apiOrigin: patch.api_origin }),
							...(channel.connection_requests === undefined || linksFrom === undefined
								? {}
								: { connectOrigin: linksFrom }),
						} satisfies Binding)
						return updated
					}),
				)
			})

			const events = Effect.fnUntraced(function* (
				workspace: WorkspaceId,
				before: string | undefined,
				limit: number,
			) {
				const owner =
					(yield* binding)?.workspaceId ?? (yield* storage.get<PendingChannel>(SETUP))?.workspaceId
				if (owner !== workspace) {
					return null
				}
				const cutoff = (yield* Clock.currentTimeMillis) - EVENT_RETENTION_MS
				const listed = yield* storage.list<ChannelEvent>({
					prefix: EVENT,
					...(before === undefined ? {} : { end: `${EVENT}${before}` }),
					limit: limit + 1,
					reverse: true,
				})
				const rows = [...listed.values()].filter(({ at }) => at > cutoff)
				const data = rows.slice(0, limit)
				return {
					data,
					next: rows.length > limit ? (data.at(-1)?.id ?? null) : null,
				} satisfies ChannelEventPage
			})

			const send = Effect.fnUntraced(function* (
				workspace: WorkspaceId,
				conversationId: string,
				text: string,
				agentId: string | null,
				takeFor: SessionId | null,
			): Effect.fn.Return<ChannelSend> {
				const owned = yield* binding
				const conversation = yield* storage.get<Conversation>(conversationKey(conversationId))
				if (owned?.workspaceId !== workspace || conversation === undefined) {
					return { status: "not_found" }
				}
				if (agentId !== null && agentId !== owned.channel.agent_id) {
					return { status: "unrelated" }
				}
				const route = replyRoute(owned)
				if (route === null) {
					return { status: "not_found" }
				}
				if (text.length > route.maxReplyCharacters) {
					return { status: "too_long", limit: route.maxReplyCharacters }
				}
				const { address } = conversation
				// Only an installed app's channel answers in a thread named after the message above it.
				if (
					takeFor !== null &&
					(address === undefined || !signedDirectChannel(owned.channel.type))
				) {
					return { status: "no_thread" }
				}
				const now = yield* Clock.currentTimeMillis
				const retryAt = yield* storage.transaction(
					Effect.gen(function* () {
						const key = sendWindowKey(conversationId)
						const window = yield* storage.get<SendWindow>(key)
						if (window === undefined || now - window.start >= SEND_WINDOW_MS) {
							yield* storage.put(key, { start: now, count: 1 } satisfies SendWindow)
							return undefined
						}
						if (window.count >= SEND_WINDOW_LIMIT) {
							return window.start + SEND_WINDOW_MS
						}
						yield* storage.put(key, { ...window, count: window.count + 1 } satisfies SendWindow)
						return undefined
					}),
				)
				if (retryAt !== undefined) {
					return { status: "rate_limited", retryAt }
				}
				if ((yield* vault.active(owned)) !== "active") {
					return { status: "unavailable" }
				}
				const id = yield* randomId(random, "chm")
				const key = `channel:${owned.channel.id}:message:${id}`
				const sent =
					owned.channel.type === "discord"
						? yield* replyDiscord(owned, address, text, key, undefined)
						: yield* deliverText(
								owned,
								route,
								conversation.thread,
								takeFor !== null && address !== undefined ? { ...address, thread: null } : address,
								text,
								key,
								[owned.channel.id, id],
							)
				if (sent.status !== "sent") {
					return { status: sent.status === "uncertain" ? "uncertain" : "refused" }
				}
				if (takeFor === null || address === undefined || sent.messageId === undefined) {
					return { status: "sent", id, conversationId, createdAt: now, takesReplies: false }
				}
				const thread = `${address.space}:${sent.messageId}`
				const taken: Conversation = {
					id: yield* conversationIdOf(digest, owned.channel.id, thread),
					thread,
					kind: conversation.kind,
					session: takeFor,
					lastActivityAt: now,
					address: { ...address, thread: sent.messageId },
				}
				// The message is posted by now, so a thread that could not be recorded is still a sent message.
				const recorded = yield* storage
					.transaction(
						Effect.andThen(
							storage.put(conversationKey(taken.id), taken),
							storage.put(takenKey(taken.id), takeFor),
						),
					)
					.pipe(
						Effect.as(true),
						Effect.catchCause((cause) =>
							Effect.as(Effect.logError("A thread's holder was not recorded", cause), false),
						),
					)
				return {
					status: "sent",
					id,
					conversationId: recorded ? taken.id : conversationId,
					createdAt: now,
					takesReplies: recorded,
				}
			})

			/** The channel as it stands, in setup or bound, or null when this workspace has none here. */
			const current = Effect.fnUntraced(function* (
				workspace: WorkspaceId,
			): Effect.fn.Return<ChannelRecord | null> {
				const owned = yield* binding
				if (owned === undefined) {
					const pending = yield* storage.get<PendingChannel>(SETUP)
					return pending?.workspaceId === workspace
						? { ...pending.channel, credential: null }
						: null
				}
				if (owned.workspaceId !== workspace) {
					return null
				}
				const channel = { ...owned.channel, credential: owned.credential }
				const resource = owned.resource
				const now = yield* Clock.currentTimeMillis
				return resource !== undefined &&
					((resource.phase === "pending" && now >= resource.deadline) ||
						(resource.receipt !== undefined && now >= Date.parse(resource.receipt.expiresAt)))
					? { ...channel, resource_state: "uncertain" as const }
					: channel
			})

			/**
			 * Creates once per request: a repeat is answered before the vendor is asked or told anything. The
			 * workspace's list changes under the same lock, so a refused request cannot take a live channel off it.
			 */
			const createOnce = <A extends ChannelRecord | string | null, E, R>(
				id: string,
				request: string,
				workspace: WorkspaceId,
				made: Effect.Effect<A, E, R>,
			) =>
				creating.withPermits(1)(
					Effect.gen(function* () {
						const earlier = yield* storage.get<string>(REQUEST)
						if (earlier !== undefined && earlier !== request) {
							return "reused_key" as const
						}
						const channel = yield* current(workspace)
						if (channel !== null) {
							return channel
						}
						if ((yield* storage.get(REVOKED)) !== undefined) {
							return "deleted" as const
						}
						if (!(yield* directory.enroll(id, workspace))) {
							return null
						}
						yield* storage.put(REQUEST, request)
						const created = yield* made
						if (created === null || typeof created === "string") {
							yield* storage.delete(REQUEST)
							yield* directory.withdraw(id, workspace, false)
						}
						return created
					}),
				)

			/**
			 * Erases everything the object holds, first asking the vendor to stop delivering, as revoking does. What stays
			 * is the workspace's ID, which refuses a creation or a write still under way. Safe to repeat.
			 */
			const erase = Effect.fnUntraced(function* (workspace: WorkspaceId) {
				const owned = yield* binding
				const owner =
					owned?.workspaceId ??
					(yield* storage.get<PendingChannel>(SETUP))?.workspaceId ??
					(yield* storage.get<WorkspaceId>(REVOKED)) ??
					workspace
				if (owner !== workspace) {
					return
				}
				if (owned !== undefined) {
					yield* unregisterWebhook(owned).pipe(Effect.catchDefect(() => Effect.void))
					if (owned.resource?.receipt !== undefined) {
						yield* queueResourceCleanup(
							owned,
							owned.channel,
							owned.resource,
							owned.resource.receipt,
						)
					}
				}
				const subscriptions = yield* storage.list({ prefix: resourceCleanupKey("") })
				for (const key of subscriptions.keys()) {
					yield* cleanResource(key).pipe(
						Effect.timeoutOption("10 seconds"),
						Effect.ignore,
						Effect.catchDefect(() => Effect.void),
					)
					yield* removeResource.cancel(key)
				}
				yield* renewResource.cancel(RESOURCE_RENEWAL)
				yield* storage.transaction(
					Effect.gen(function* () {
						yield* storage.put(REVOKED, workspace)
						yield* storage.put(ERASED, true)
					}),
				)
				while (true) {
					const listed = yield* storage.list({ limit: ERASE_BATCH })
					const keys = [...listed.keys()].filter((key) => key !== REVOKED && key !== ERASED)
					if (keys.length === 0) {
						return
					}
					yield* storage.delete(keys)
				}
			})
			return {
				enroll: (id: string) =>
					reportDefects(
						Effect.orDie(
							storage.transaction(
								Effect.gen(function* () {
									if ((yield* storage.get(CLOSED)) !== undefined) {
										return false
									}
									yield* storage.put(enrolledKey(id), true)
									return true
								}),
							),
						),
					),
				withdraw: (id: string, revoked = false) =>
					reportDefects(
						Effect.orDie(
							storage.transaction(
								Effect.gen(function* () {
									yield* storage.delete(enrolledKey(id))
									if (revoked) {
										yield* storage.put(retiredKey(id), true)
									}
								}),
							),
						),
					),
				close: (limit: number) =>
					reportDefects(
						Effect.orDie(
							storage.transaction(
								Effect.gen(function* () {
									yield* storage.put(CLOSED, true)
									const live = yield* storage.list({ prefix: ENROLLED, limit })
									const revoked = yield* storage.list({ prefix: RETIRED, limit })
									return [
										...[...live.keys()].map((key) => key.slice(ENROLLED.length)),
										...[...revoked.keys()].map((key) => key.slice(RETIRED.length)),
									].slice(0, limit)
								}),
							),
						),
					),
				drop: (id: string) =>
					reportDefects(
						Effect.orDie(Effect.asVoid(storage.delete([enrolledKey(id), retiredKey(id)]))),
					),
				erase: (workspace: WorkspaceId) =>
					reportDefects(Effect.orDie(hold.withPermits(1)(erase(workspace)))),
				enrolled: (after: string | undefined, limit: number) =>
					reportDefects(
						Effect.orDie(
							Effect.map(
								storage.list<true>({
									prefix: ENROLLED,
									...(after === undefined ? {} : { startAfter: enrolledKey(after) }),
									limit,
								}),
								(listed) => [...listed.keys()].map((key) => key.slice(ENROLLED.length)),
							),
						),
					),
				create: (
					id: string,
					input: ChannelInput,
					secret: string,
					workspace: WorkspaceId,
					verificationToken: string | undefined,
					formOrigin: string | undefined,
					resourceNonce: string | undefined,
					replySigningSecret: string | undefined,
				) =>
					reportDefects(
						Effect.orDie(
							create(
								id,
								input,
								secret,
								workspace,
								verificationToken,
								formOrigin,
								resourceNonce,
								replySigningSecret,
							),
						),
					),
				createOnce: (request: string, workspace: WorkspaceId, args: Parameters<typeof create>) =>
					reportDefects(Effect.orDie(createOnce(args[0], request, workspace, create(...args)))),
				createPendingOnce: (
					request: string,
					workspace: WorkspaceId,
					args: Parameters<typeof createPending>,
				) =>
					reportDefects(
						Effect.orDie(createOnce(args[0], request, workspace, createPending(...args))),
					),
				receiveResource: (url: string, bytes: string) =>
					reportDefects(Effect.orDie(receiveResource(url, bytes))),
				get: (workspace: WorkspaceId, listing = false) =>
					reportDefects(
						Effect.orDie(
							Effect.gen(function* () {
								const channel = yield* current(workspace)
								return channel === null &&
									listing &&
									(yield* binding) === undefined &&
									(yield* storage.get(SETUP)) === undefined &&
									(yield* storage.get(REVOKED)) === workspace
									? ("revoked" as const)
									: channel
							}),
						),
					),
				revoke: (workspace: WorkspaceId) =>
					reportDefects(
						Effect.orDie(
							Effect.gen(function* () {
								const revoked = yield* hold.withPermits(1)(
									storage.transaction(
										Effect.gen(function* () {
											const owned = yield* binding
											if (owned === undefined) {
												const pending = yield* storage.get<PendingChannel>(SETUP)
												if (pending?.workspaceId === workspace) {
													yield* storage.delete(SETUP)
													yield* storage.put(REVOKED, workspace)
													return true
												}
												return (yield* storage.get(REVOKED)) === workspace
											}
											if (owned.workspaceId !== workspace) {
												return false
											}
											yield* storage.put(REVOKED, workspace)
											yield* storage.delete(BINDING)
											for (const prefix of [IDENTITY, PAIRING_OFFER, PAIRING_TRIES]) {
												const linked = yield* storage.list({ prefix })
												for (const key of linked.keys()) {
													yield* storage.delete(key)
												}
											}
											if (owned.resource?.receipt !== undefined) {
												yield* queueResourceCleanup(
													owned,
													owned.channel,
													owned.resource,
													owned.resource.receipt,
												)
											}
											return owned
										}),
									),
								)
								if (typeof revoked === "boolean") {
									return revoked
								}
								yield* unregisterWebhook(revoked)
								return true
							}),
						),
					),
				events: (workspace: WorkspaceId, before: string | undefined, limit: number) =>
					reportDefects(Effect.orDie(events(workspace, before, limit))),
				replyCredential: (workspace: WorkspaceId) =>
					reportDefects(
						Effect.orDie(
							Effect.map(binding, (owned) =>
								owned === undefined || owned.workspaceId !== workspace ? null : owned.credential,
							),
						),
					),
				openTest: (workspace: WorkspaceId) =>
					reportDefects(
						Effect.orDie(
							Effect.gen(function* () {
								const owned = yield* binding
								if (owned === undefined) {
									const pending = yield* storage.get<PendingChannel>(SETUP)
									return pending?.workspaceId === workspace ? ("pending" as const) : null
								}
								if (owned.workspaceId !== workspace) {
									return null
								}
								const session = yield* sessionFor(
									owned,
									{ thread: yield* randomId(random, "test") },
									{
										title: `Test of channel ${owned.channel.id}`,
										metadata: { inbound_channel_id: owned.channel.id, channel_test: "true" },
									},
								)
								return session === null || session === "retry" || session === "agent_archived"
									? "unavailable"
									: session
							}),
						),
					),
				createPending: (id: string, input: PendingInput, workspace: WorkspaceId) =>
					reportDefects(Effect.orDie(createPending(id, input, workspace))),
				update: (workspace: WorkspaceId, patch: ChannelPatch) =>
					reportDefects(Effect.orDie(hold.withPermits(1)(update(workspace, patch)))),
				challenge: (query: string) => reportDefects(Effect.orDie(challenge(query))),
				customVerificationHeaders: () => reportDefects(Effect.orDie(customVerificationHeaders)),
				receive: (headers: Readonly<Record<string, string>>, bytes: string) =>
					reportDefects(Effect.orDie(receive(headers, bytes))),
				conversations: (
					workspace: WorkspaceId,
					after: string | undefined,
					limit: number,
					sender: string | undefined,
				) => reportDefects(Effect.orDie(conversations(workspace, after, limit, sender))),
				createIdentity: (
					workspace: WorkspaceId,
					sender: string,
					vaultIds: ReadonlyArray<VaultId>,
				) => reportDefects(Effect.orDie(createIdentity(workspace, sender, vaultIds))),
				createPairingCode: (
					workspace: WorkspaceId,
					vaultIds: ReadonlyArray<VaultId>,
					createdBy: string,
					expiresInSeconds: number | undefined,
				) =>
					reportDefects(
						Effect.orDie(createPairingCode(workspace, vaultIds, createdBy, expiresInSeconds)),
					),
				identities: (workspace: WorkspaceId, after: string | undefined, limit: number) =>
					reportDefects(Effect.orDie(identities(workspace, after, limit))),
				identity: (workspace: WorkspaceId, identityId: string) =>
					reportDefects(Effect.orDie(identity(workspace, identityId))),
				deleteIdentity: (workspace: WorkspaceId, identityId: string) =>
					reportDefects(Effect.orDie(deleteIdentity(workspace, identityId))),
				send: (
					workspace: WorkspaceId,
					conversationId: string,
					text: string,
					agentId: string | null,
					takeFor: SessionId | null,
				) => reportDefects(Effect.orDie(send(workspace, conversationId, text, agentId, takeFor))),
				apiOrigin: (workspace: WorkspaceId) =>
					reportDefects(
						Effect.orDie(
							Effect.map(binding, (owned) =>
								owned?.workspaceId === workspace ? (owned.apiOrigin ?? null) : null,
							),
						),
					),
				connectOrigin: (workspace: WorkspaceId, conversationId: string) =>
					reportDefects(
						Effect.orDie(
							Effect.gen(function* () {
								const owned = yield* binding
								const kind = (yield* storage.get<Conversation>(conversationKey(conversationId)))
									?.kind
								// A link for one person's account is never handed to a room.
								return owned?.workspaceId !== workspace || kind === "shared"
									? null
									: (owned.connectOrigin ?? null)
							}),
						),
					),
			}
		}),
	),
)

export const InboundChannelsLive = Layer.effect(
	InboundChannels,
	Effect.gen(function* () {
		const host = yield* ObjectHost
		const configured = Option.getOrUndefined(
			yield* Config.option(Config.String(INBOUND_REGISTRATION_ORIGIN_ENV)),
		)
		const formOrigin =
			configured === undefined ? undefined : (parsePublicHttpsWebhookUrl(configured) ?? undefined)
		const directory = ChannelDirectory.of({
			// An object still on the release before this one answers nothing, and has enrolled the channel.
			enroll: (id, workspace) =>
				Effect.map(
					Effect.suspend(() => call(directoryOf(workspace), "enroll", id)),
					(enrolled) => enrolled !== false,
				),
			withdraw: (id, workspace, revoked) =>
				Effect.suspend(() => call(directoryOf(workspace), "withdraw", id, revoked)),
		})
		const call = placedObjectCalls<Effect.Success<Effect.Success<typeof channelObject>>>(
			yield* host.declare(
				"InboundChannels",
				yield* channelObject.pipe(Effect.provideService(ChannelDirectory, directory)),
			),
		)
		const get = (id: string, workspace: WorkspaceId) =>
			Effect.map(call(id, "get", workspace), (channel) => (channel === "revoked" ? null : channel))
		const { withdraw } = directory
		/** Keeps the channel on its workspace's list from before it is made, unless it is refused. */
		const enrolled = Effect.fnUntraced(function* <A extends ChannelRecord | string | null>(
			id: string,
			workspace: WorkspaceId,
			made: Effect.Effect<A>,
		) {
			if (!(yield* directory.enroll(id, workspace))) {
				return null
			}
			const created = yield* made
			if (created === null || typeof created === "string") {
				yield* withdraw(id, workspace, false)
			}
			return created
		})
		return {
			// A missing binding can still be in flight. Only a matching tombstone permits list cleanup.
			create: (
				id,
				input,
				secret,
				workspace,
				verificationToken,
				resourceNonce,
				replySigningSecret,
				connectOrigin,
				request,
			) => {
				const args = [
					id,
					connectOrigin === undefined ? input : { ...input, connect_origin: connectOrigin },
					secret,
					workspace,
					verificationToken,
					formOrigin,
					resourceNonce,
					replySigningSecret,
				] as const
				return request === undefined
					? enrolled(id, workspace, call(id, "create", ...args))
					: call(id, "createOnce", request, workspace, [...args])
			},
			createPending: (id, input, workspace, connectOrigin, request) => {
				const args = [
					id,
					connectOrigin === undefined ? input : { ...input, connect_origin: connectOrigin },
					workspace,
				] as const
				return request === undefined
					? enrolled(id, workspace, call(id, "createPending", ...args))
					: call(id, "createPendingOnce", request, workspace, [...args])
			},
			list: Effect.fnUntraced(function* (workspace, after, limit) {
				const ids = yield* call(directoryOf(workspace), "enrolled", after, limit + 1)
				const page = ids.slice(0, limit)
				const data = yield* Effect.forEach(
					page,
					Effect.fnUntraced(function* (id) {
						const channel = yield* call(id, "get", workspace, true)
						if (channel === "revoked") {
							yield* withdraw(id, workspace, true)
							return null
						}
						return channel
					}),
					{ concurrency: LIST_READS },
				)
				return {
					data: data.filter((channel) => channel !== null),
					next: ids.length > limit ? (page.at(-1) ?? null) : null,
				}
			}),
			replyingWith: Effect.fnUntraced(function* (workspace, reference) {
				let after: string | undefined
				while (true) {
					const ids = yield* call(directoryOf(workspace), "enrolled", after, LIST_PAGE)
					const credentials = yield* Effect.forEach(
						ids,
						(id) => call(id, "replyCredential", workspace),
						{ concurrency: LIST_READS },
					)
					const index = credentials.findIndex(
						(credential) =>
							credential !== null &&
							credential.vault_id === reference.vault_id &&
							(reference.credential_id === undefined ||
								credential.credential_id === reference.credential_id),
					)
					if (index !== -1) {
						return ids[index] ?? null
					}
					if (ids.length < LIST_PAGE) {
						return null
					}
					after = ids.at(-1)
				}
			}),
			receiveResource: (id, url, bytes) => call(id, "receiveResource", url, Base64.encode(bytes)),
			get,
			openTest: (id, workspace) => call(id, "openTest", workspace),
			update: (id, workspace, patch) => call(id, "update", workspace, patch),
			events: (id, workspace, before, limit) => call(id, "events", workspace, before, limit),
			revoke: Effect.fnUntraced(function* (id, workspace) {
				const revoked = yield* call(id, "revoke", workspace)
				if (revoked) {
					yield* withdraw(id, workspace, true)
				}
				return revoked
			}),
			erasePage: Effect.fnUntraced(function* (workspace, limit) {
				const directory = directoryOf(workspace)
				const ids = yield* call(directory, "close", limit)
				yield* Effect.forEach(
					ids,
					(id) => Effect.andThen(call(id, "erase", workspace), call(directory, "drop", id)),
					{ concurrency: 4, discard: true },
				)
				return ids.length
			}),
			challenge: (id, query) => call(id, "challenge", query),
			customVerificationHeaders: (id) => call(id, "customVerificationHeaders"),
			receive: (id, headers, bytes) => call(id, "receive", headers, Base64.encode(bytes)),
			conversations: (id, workspace, after, limit, sender) =>
				call(id, "conversations", workspace, after, limit, sender),
			createIdentity: (id, workspace, sender, vaultIds) =>
				call(id, "createIdentity", workspace, sender, vaultIds),
			identities: (id, workspace, after, limit) => call(id, "identities", workspace, after, limit),
			identity: (id, workspace, identityId) => call(id, "identity", workspace, identityId),
			createPairingCode: (id, workspace, vaultIds, createdBy, expiresInSeconds) =>
				call(id, "createPairingCode", workspace, vaultIds, createdBy, expiresInSeconds),
			deleteIdentity: (id, workspace, identityId) =>
				call(id, "deleteIdentity", workspace, identityId),
			send: (id, workspace, conversationId, text, agentId, takeFor) =>
				call(id, "send", workspace, conversationId, text, agentId, takeFor),
			apiOrigin: (id, workspace) => call(id, "apiOrigin", workspace),
			connectOrigin: (id, workspace, conversationId) =>
				call(id, "connectOrigin", workspace, conversationId),
		}
	}),
)
