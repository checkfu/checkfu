import { Agent } from "@checkfu/domain/Agent/Agent.aggregate"
import { AgentId } from "@checkfu/domain/Agent/Agent.id"
import { Environment } from "@checkfu/domain/Environment/Environment.aggregate"
import { EnvironmentId } from "@checkfu/domain/Environment/Environment.id"
import { admissionRefusal } from "@checkfu/domain/Session/AdmissionRefusal"
import { BoundedAgentId, BoundedEnvironmentId } from "@checkfu/domain/Session/AdmitSession.command"
import { FileId } from "@checkfu/domain/File/File.id"
import {
	AdmitMountedSession,
	AdmitMountedSessionDecision,
} from "@checkfu/domain/Session/AdmitMountedSession.decision"
import { messageContent, SendUserMessage } from "@checkfu/domain/Session/SendUserMessage.command"
import type { MessageImage } from "@checkfu/domain/Session/SendUserMessage.command"
import { Session, sessionWasAdmitted } from "@checkfu/domain/Session/Session.aggregate"
import { SessionId } from "@checkfu/domain/Session/Session.id"
import { SessionView } from "@checkfu/domain/Session/SessionView.view"
import { MAX_MESSAGE_TEXT_LENGTH } from "@checkfu/domain/Session/SessionTypes"
import { TurnInput } from "@checkfu/domain/Session/TurnInput.view"
import {
	formMessageTransport,
	prepareFormMessageLookup,
	receiveChannelDeliveries,
} from "@checkfu/integrations/channel-messages"
import type {
	CatalogChannelSource,
	ChannelDelivery,
	ChannelMessage,
} from "@checkfu/integrations/channel-messages"
import { webhookHandshake, webhookHeaders } from "@checkfu/integrations/webhooks"
import { parsePublicHttpsWebhookUrl } from "@checkfu/sdk/WebhookUrl"
import { statusOf } from "@checkfu/sdk/Api"
import type { CreateInboundChannel, InboundChannel } from "@checkfu/sdk/Api"
import { MAX_MESSAGE_IMAGES, truncateText } from "@checkfu/sdk/Schemas"
import type { AutomationSessionInputs, WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Callback from "alchemy/Callback"
import { ObjectHost, ObjectState, reportDefects } from "alchemy/Workers/ObjectHost"
import * as Clock from "effect/Clock"
import * as Config from "effect/Config"
import * as Context from "effect/Context"
import * as Digest from "effect/crypto/Digest"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Base64 from "effect/encoding/Base64"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import * as Semaphore from "effect/Semaphore"
import { idempotentCommandId, idempotentId } from "../Http/HttpHelpers.ts"
import { queuedImagesTooLarge } from "../Http/MessageImages.ts"
import { makeSessionInputs } from "../Http/SessionInputs.ts"
import type { ChannelImageRequest } from "../Connection/VaultChannelFile.ts"
import { callPlacedObject } from "../Placement.ts"
import {
	catalogChannel,
	channelRequiresVerificationToken,
	customChannel,
	signedDirectChannel,
	sharedChannelDelivery,
} from "./CatalogChannels.ts"
import { channelImage, makeInboundChannelImages } from "./InboundChannelImages.ts"
import { InboundChannelVault } from "./InboundChannelVault.ts"
import { InboundSecrets } from "./InboundSecrets.ts"
import { INBOUND_REGISTRATION_ORIGIN_ENV, MAX_INBOUND_BYTES } from "./Inbound.ts"

type ChannelInput = Omit<CreateInboundChannel, "signing_secret" | "verification_token">
type CreateChannelResult =
	| InboundChannel
	| "invalid_credential"
	| "invalid_coordinates"
	| "invalid_form_coordinates"
	| "invalid_custom_options"
	| "invalid_verification_token"
	| "unsupported_channel"
	| null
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
	) => Effect.Effect<CreateChannelResult>
	readonly get: (id: string, workspace: WorkspaceId) => Effect.Effect<InboundChannel | null>
	readonly revoke: (id: string, workspace: WorkspaceId) => Effect.Effect<boolean>
	readonly challenge: (id: string, query: string) => Effect.Effect<ChannelReply>
	readonly customVerificationHeaders: (id: string) => Effect.Effect<ReadonlyArray<string>>
	readonly receive: (
		id: string,
		headers: Readonly<Record<string, string>>,
		bytes: Uint8Array,
	) => Effect.Effect<ChannelReply>
}

export const InboundChannels = Context.Reference<Service | null>(
	"@checkfu/api/Incoming/InboundChannels",
	{
		defaultValue: () => null,
	},
)

interface Binding {
	readonly channel: InboundChannel
	readonly workspaceId: WorkspaceId
	readonly credential: ChannelInput["credential"]
	readonly authorization: string
	readonly sealed: string
	readonly sealedVerificationToken?: string
	readonly customOptions?: NonNullable<ChannelInput["options"]>
	readonly sessionInputs: AutomationSessionInputs
}

interface DeliveryJob {
	readonly deliveryId: string
	readonly position: number
	readonly thread: string
	readonly text: string
	readonly receivedAt: number
	readonly file?: ChannelImageRequest
	readonly image?: MessageImage | null
}

interface ReplyJob {
	readonly session: SessionId
	readonly thread: string
	readonly turn: number
	readonly receivedAt: number
	readonly state: "pending" | "sending" | "sent" | "uncertain"
}

const BINDING = "binding"
const REVOKED = "revoked"
const PENDING = "pending"
const MAX_PENDING = 32
const MAX_THREAD_PENDING = 8
interface ThreadQueue {
	readonly head: number
	readonly tail: number
}
const queueKey = (thread: string) => `queue:${thread}`
const FORM_MESSAGE_MAX_AGE_MS = 10 * 60 * 1000
const REPLY_MS = 10 * 60 * 1000
const jobKey = (id: string) => `delivery:${id}`
const seenKey = (deliveryId: string) => `received:${deliveryId}`
const verificationTokenScope = (id: string) => `channel-verification:${id}`
const replyKey = (session: SessionId, turn: number) => `reply:${session}:${turn}`
const missing: ChannelReply = { status: 404, body: { error: "Incoming channel not found." } }
const unauthorized: ChannelReply = { status: 401, body: { error: "Invalid or expired signature." } }
const accepted: ChannelReply = { status: 200, body: { status: "accepted" } }
const ignored: ChannelReply = { status: 200, body: { status: "ignored" } }

function formAddress(channel: Pick<InboundChannel, "identity_id" | "recipient">) {
	return channel.identity_id === undefined || channel.recipient === undefined
		? null
		: { account: channel.identity_id, recipient: channel.recipient }
}

const channelSource = (binding: Binding) =>
	binding.customOptions === undefined
		? binding.channel.type
		: customChannel(binding.customOptions)?.source

function deliveryRoute(
	channel: InboundChannel,
	source: CatalogChannelSource,
	event: ChannelDelivery,
	message: ChannelMessage,
): { readonly deliveryId: string; readonly thread: string; readonly retrySeconds?: number } | null {
	const surface = typeof source === "string" ? catalogChannel(source)?.surface : undefined
	if (surface?.shared_conversation !== undefined && channel.identity_id !== undefined) {
		return sharedChannelDelivery(channel, event, message)
	}
	if (channel.identity_id !== undefined) {
		const signed = surface?.signed_conversation
		const resource = signed?.request !== undefined
		const proof =
			typeof source === "string" && signed === undefined
				? (surface?.private_conversation_check?.proof ?? "shared_token")
				: "signature"
		if (
			event.proof !== proof ||
			(proof === "signature" &&
				(resource ? message.space : event.account) !== channel.identity_id) ||
			message.kind !== "direct" ||
			message.space !== channel.space ||
			message.thread !== null ||
			(signed === undefined
				? !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u.test(message.id)
				: (!resource && message.sender !== channel.space) || message.id.length > 512)
		) {
			return null
		}
		return {
			deliveryId: message.id,
			thread: channel.space,
			...(signed === undefined ? {} : { retrySeconds: signed.retry_seconds }),
		}
	}
	const { admission } = event
	return admission === undefined ||
		admission.appId !== channel.application_id ||
		admission.installation.team !== channel.team_id ||
		admission.installation.botUser !== channel.bot_user_id ||
		admission.reply.space !== channel.space
		? null
		: { deliveryId: admission.deliveryId, thread: admission.reply.thread }
}

const reschedule = <A>(callback: Callback.Callback<A>, id: string, payload: A) =>
	Effect.gen(function* () {
		const status = yield* callback.getStatus(id)
		yield* callback.schedule(id, {
			after: "2 seconds",
			payload,
			progress: (status?.progress ?? 0) + 1,
		})
	})

const channelObject = Effect.gen(function* () {
	const agents = yield* Agent
	const environments = yield* Environment
	const sessions = yield* Session
	const views = yield* SessionView
	const turns = yield* TurnInput
	const admit = yield* AdmitMountedSessionDecision
	const inputs = yield* makeSessionInputs
	const vault = yield* InboundChannelVault
	const images = yield* makeInboundChannelImages
	const digest = yield* Digest.Digest
	const secrets = yield* InboundSecrets

	const target = Effect.fnUntraced(function* (input: ChannelInput, workspace: WorkspaceId) {
		const agent = {
			id: AgentId.make(input.agent_id),
			state: yield* agents.get(AgentId.make(input.agent_id)),
		}
		const environment = {
			id: EnvironmentId.make(input.environment_id),
			state: yield* environments.get(EnvironmentId.make(input.environment_id)),
		}
		return admissionRefusal(agent, environment, agent.state.version, {}, workspace) === undefined
			? agent.state.version
			: null
	})

	return { sessions, views, turns, admit, inputs, vault, images, digest, secrets, target }
}).pipe(
	Effect.map(({ sessions, views, turns, admit, inputs, vault, images, digest, secrets, target }) =>
		Effect.gen(function* () {
			const { storage } = yield* ObjectState
			const hold = Semaphore.makeUnsafe(1)
			const binding = storage.get<Binding>(BINDING)
			const sessionFor = Effect.fnUntraced(function* (owned: Binding, job: DeliveryJob) {
				const session = SessionId.make(
					yield* idempotentId(digest, "sess", [
						"channel",
						owned.workspaceId,
						owned.channel.id,
						owned.channel.application_id,
						owned.channel.team_id,
						owned.channel.bot_user_id,
						owned.channel.space,
						job.thread,
					]),
				)
				const current = yield* sessions.get(session)
				if (sessionWasAdmitted(current)) {
					if (current.workspace_id !== owned.workspaceId || current._tag === "Terminated") {
						return null
					}
					const visible = yield* views
						.waitFor(Session.ref(session), { id: session }, { timeout: "5 seconds" })
						.pipe(Effect.orElseSucceed(() => null))
					if (visible === null) {
						return "retry" as const
					}
					return visible.agent_id === owned.channel.agent_id &&
						visible.environment_id === owned.channel.environment_id
						? session
						: null
				}
				if (current._tag !== "Uninitialized") {
					return null
				}
				const version = yield* target(
					{ ...owned.channel, credential: owned.credential },
					owned.workspaceId,
				)
				if (version === null) {
					return null
				}
				const prepared = yield* inputs
					.resolve(
						session,
						AgentId.make(owned.channel.agent_id),
						version,
						EnvironmentId.make(owned.channel.environment_id),
						owned.sessionInputs,
						undefined,
						owned.workspaceId,
					)
					.pipe(Effect.result)
				if (Result.isFailure(prepared)) {
					const error = prepared.failure
					return "type" in error && error.type === "error" && statusOf(error) >= 500
						? ("retry" as const)
						: null
				}
				const receipt = yield* admit
					.send(
						new AdmitMountedSession({
							session_id: session,
							workspace_id: owned.workspaceId,
							agent_id: BoundedAgentId.make(owned.channel.agent_id),
							agent_version: version,
							environment_id: BoundedEnvironmentId.make(owned.channel.environment_id),
							title: null,
							...prepared.success,
							vault_ids: owned.sessionInputs.vault_ids,
							initial: { type: "idle" },
						}),
						{ commandId: session },
					)
					.pipe(Effect.option)
				return Option.isSome(receipt) &&
					receipt.value.events.some((event) => event._tag === "session.created")
					? session
					: ("retry" as const)
			})

			const runReply = Effect.fnUntraced(function* (key: string) {
				const job = yield* storage.get<ReplyJob>(key)
				if (job === undefined || job.state !== "pending") {
					return
				}
				const owned = yield* binding
				if (owned === undefined || (yield* Clock.currentTimeMillis) - job.receivedAt >= REPLY_MS) {
					yield* storage.delete(key)
					return
				}
				const source = channelSource(owned)
				const catalog = typeof source === "string" ? catalogChannel(source) : undefined
				const shared =
					owned.channel.identity_id !== undefined &&
					catalog?.surface.shared_conversation !== undefined
				const form = formAddress(owned.channel)
				const transport =
					form === null || source === undefined ? null : formMessageTransport(source)
				const maxReplyCharacters =
					transport?.maxReplyCharacters ??
					(typeof source === "string"
						? catalog?.channel.maxReplyCharacters
						: source?.surfaces?.channel?.maxReplyCharacters)
				if (source === undefined || maxReplyCharacters === undefined) {
					yield* storage.delete(key)
					return
				}
				const access = yield* vault.active(owned)
				if (access === "ended") {
					yield* storage.delete(key)
					return
				}
				if (access === "unavailable") {
					yield* reschedule(reply, key, key)
					return
				}
				const view = Option.getOrNull(yield* turns.get(Session.ref(job.session)))
				const text = view?.published.find((turn) => turn.turn === job.turn)?.assistant
				if (text === undefined) {
					yield* reschedule(reply, key, key)
					return
				}
				// Keep this durable fence before an external POST whose receipt can be lost.
				yield* storage.put(key, { ...job, state: "sending" })
				const sent = yield* form !== null
					? vault.replyForm(
							owned,
							source,
							form,
							owned.channel.space,
							truncateText(text, maxReplyCharacters),
							key,
						)
					: vault.reply(
							owned,
							source,
							{
								space: owned.channel.space,
								thread: owned.channel.identity_id === undefined ? job.thread : null,
								...(owned.channel.identity_id === undefined ||
								(!shared && catalog?.surface.signed_conversation === undefined)
									? {}
									: { route: owned.channel.identity_id }),
							},
							truncateText(text, maxReplyCharacters),
							key,
							shared ? owned.channel.bot_user_id : undefined,
						)
				yield* storage.put(key, { ...job, state: sent ? "sent" : "uncertain" } satisfies ReplyJob)
			})
			const reply: Callback.Callback<string> = yield* Callback.makeCallback(
				"replyToChannelTurn",
				(key: string) => Effect.orDie(hold.withPermits(1)(runReply(key))),
			)

			const forget: Callback.Callback<string> = yield* Callback.makeCallback(
				"expireChannelDelivery",
				(key: string) => Effect.orDie(storage.delete(key)),
			)

			const admitMessage = Effect.fnUntraced(function* (
				job: DeliveryJob,
			): Effect.fn.Return<ReplyJob | "retry" | null> {
				const owned = yield* binding
				if (owned === undefined || (yield* Clock.currentTimeMillis) - job.receivedAt >= REPLY_MS) {
					return null
				}
				const access = yield* vault.active(owned)
				if (access !== "active") {
					return access === "unavailable" ? "retry" : null
				}
				const session = yield* sessionFor(owned, job)
				if (session === "retry") {
					return "retry"
				}
				if (session === null) {
					return null
				}
				const commandId = yield* idempotentCommandId(digest, "channel-message", [
					owned.channel.id,
					job.deliveryId,
				])
				let image = job.image ?? null
				if (job.file !== undefined && job.image === undefined) {
					const view = Option.getOrNull(
						yield* views.get(Session.ref(session)).pipe(Effect.orElseSucceed(Option.none)),
					)
					if (view === null) {
						return "retry"
					}
					const prepared = yield* images.prepare(
						owned,
						owned.channel.type,
						job.file,
						view,
						job.deliveryId,
					)
					if (prepared === "retry") {
						return "retry"
					}
					image = prepared
					// Fence the message content before a command whose receipt could be lost.
					yield* storage.put(jobKey(job.deliveryId), { ...job, image })
				}
				if (job.text === "" && image === null) {
					return null
				}
				// Published turns require nonempty user text, including a turn carrying only an image.
				const text = job.text === "" ? "Image attachment" : job.text
				if (image !== null && (yield* sessions.get(session))._tag === "Running") {
					const turn = Option.getOrNull(
						yield* turns.get(Session.ref(session)).pipe(Effect.orElseSucceed(Option.none)),
					)
					if (turn === null) {
						return "retry"
					}
					if (!turn.unsent_command_ids?.includes(commandId)) {
						const next = [...(turn.unsent_images ?? []), image]
						const sizes = yield* Effect.forEach(next, ({ file_id }) =>
							Effect.map(images.files.get(FileId.make(file_id)), (file) => file.size),
						)
						if (
							next.length > MAX_MESSAGE_IMAGES ||
							queuedImagesTooLarge([...turn.unsent, text], sizes) !== undefined
						) {
							return "retry"
						}
					}
				}
				const current = yield* vault.active(owned)
				if (current !== "active") {
					return current === "unavailable" ? "retry" : null
				}
				const sent = yield* sessions
					.send(
						new SendUserMessage({
							session_id: session,
							content: messageContent(text),
							...(image === null ? {} : { images: [image] }),
						}),
						{ commandId },
					)
					.pipe(Effect.result)
				if (Result.isFailure(sent)) {
					const { _tag } = sent.failure
					return _tag === "SessionNotFound" ||
						_tag === "SessionTerminated" ||
						_tag === "CommandIdReused"
						? null
						: "retry"
				}
				const turn = sent.success.reply?.turn
				return turn === undefined
					? "retry"
					: {
							session,
							thread: job.thread,
							turn,
							receivedAt: job.receivedAt,
							state: "pending",
						}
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
					yield* reschedule(deliver, id, id)
					return
				}
				const replyJob = yield* admitMessage(job).pipe(
					Effect.catchDefect(() => Effect.succeed("retry" as const)),
				)
				if (replyJob === "retry") {
					yield* reschedule(deliver, id, id)
					return
				}
				yield* storage.transaction(
					Effect.gen(function* () {
						if (replyJob !== null) {
							const replyId = replyKey(replyJob.session, replyJob.turn)
							if ((yield* storage.get<ReplyJob>(replyId)) === undefined) {
								yield* storage.put(replyId, replyJob)
								yield* reply.schedule(replyId, { after: "1 second", payload: replyId })
								yield* forget.schedule(replyId, { after: "1 day", payload: replyId })
							}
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

			const create = Effect.fnUntraced(function* (
				id: string,
				input: ChannelInput,
				secret: string,
				workspaceId: WorkspaceId,
				verificationToken: string | undefined,
				formOrigin: string | undefined,
			) {
				const { application_id, team_id, identity_id } = input
				const coordinates =
					identity_id === undefined && application_id !== undefined && team_id !== undefined
						? { application_id, team_id }
						: identity_id !== undefined && application_id === undefined && team_id === undefined
							? { identity_id }
							: null
				if (coordinates === null) {
					return "invalid_coordinates" as const
				}
				const { options } = input
				const custom = options === undefined ? undefined : customChannel(options)
				const surface = catalogChannel(input.type)?.surface
				const shared = surface?.shared_conversation !== undefined
				const form = formAddress(input)
				const formTransport = formMessageTransport(input.type)
				if (
					(input.recipient !== undefined ||
						formTransport !== null ||
						input.space.startsWith("+")) &&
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
						(identity_id === undefined
							? signedDirectChannel(input.type)
							: shared ||
								surface?.private_conversation_check !== undefined ||
								surface?.signed_conversation !== undefined)
					if (!supported) {
						return "unsupported_channel" as const
					}
				}
				if (
					channelRequiresVerificationToken(input.type) !== (verificationToken !== undefined) ||
					verificationToken === secret
				) {
					return "invalid_verification_token" as const
				}
				if ((yield* target(input, workspaceId)) === null) {
					return null
				}
				const scope = { workspaceId, credential: input.credential }
				const checkId = `channel:${id}:check`
				const checkConversation = shared ? vault.checkShared : vault.checkPrivate
				const proof = yield* form !== null
					? vault.checkForm(scope, input.type, form, input.space, checkId)
					: identity_id === undefined
						? Effect.map(vault.check(scope, input.type, checkId), (receipt) =>
								receipt !== null && receipt.installation.team === team_id
									? { identity: receipt.installation.botUser, authorization: receipt.authorization }
									: null,
							)
						: custom !== undefined
							? vault.checkCustom(scope, identity_id, custom.replyUrl)
							: checkConversation(
									scope,
									input.type,
									{ identity: identity_id, space: input.space },
									checkId,
								)
				if (proof === null) {
					return "invalid_credential" as const
				}
				const sealed = yield* secrets.seal(id, secret)
				const sealedVerificationToken =
					verificationToken === undefined
						? undefined
						: yield* secrets.seal(verificationTokenScope(id), verificationToken)
				const channel: InboundChannel = {
					id,
					type: input.type,
					agent_id: input.agent_id,
					environment_id: input.environment_id,
					...coordinates,
					space: input.space,
					...(form === null
						? {}
						: {
								recipient: form.recipient,
								receiver_url: new URL(`/v1/incoming/${id}`, formOrigin).href,
							}),
					bot_user_id: proof.identity,
					path: `/v1/incoming/${id}`,
				}
				return yield* storage.transaction(
					Effect.gen(function* () {
						if ((yield* binding) !== undefined || (yield* storage.get(REVOKED)) !== undefined) {
							return null
						}
						yield* storage.put(BINDING, {
							channel,
							workspaceId,
							credential: input.credential,
							authorization: proof.authorization,
							sealed,
							...(options === undefined ? {} : { customOptions: options }),
							...(sealedVerificationToken === undefined ? {} : { sealedVerificationToken }),
							sessionInputs: {
								resources: [],
								custom_tools: "refuse",
								approvals: "refuse",
								vault_ids: input.vault_ids ?? [],
								mcp_server_credentials: input.mcp_server_credentials ?? [],
								machine_credentials: [],
							},
						} satisfies Binding)
						return channel
					}),
				)
			})
			const enqueue = Effect.fnUntraced(function* (
				incoming: Omit<DeliveryJob, "position">,
				retrySeconds?: number,
			) {
				const { deliveryId, thread } = incoming
				return yield* storage.transaction(
					Effect.gen(function* () {
						if ((yield* binding) === undefined) {
							return missing
						}
						const key = seenKey(deliveryId)
						if ((yield* storage.get(key)) !== undefined) {
							return accepted
						}
						const threadKey = queueKey(thread)
						const queue = (yield* storage.get<ThreadQueue>(threadKey)) ?? { head: 1, tail: 0 }
						const pending = (yield* storage.get<number>(PENDING)) ?? 0
						const position = queue.tail + 1
						if (pending >= MAX_PENDING || position - queue.head >= MAX_THREAD_PENDING) {
							return {
								status: 429,
								body: { error: "The channel has too many pending messages." },
							} satisfies ChannelReply
						}
						yield* storage.put(PENDING, pending + 1)
						yield* storage.put(threadKey, { ...queue, tail: position })
						yield* storage.put(key, true)
						yield* storage.put(jobKey(deliveryId), { ...incoming, position } satisfies DeliveryJob)
						yield* deliver.schedule(deliveryId, {
							after: "1 second",
							payload: deliveryId,
						})

						yield* forget.schedule(key, {
							after: retrySeconds === undefined ? "1 day" : Duration.seconds(retrySeconds),
							payload: key,
						})
						return accepted
					}),
				)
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
				if (owned !== undefined && formAddress(owned.channel) !== null) {
					return webhookHeaders(owned.channel.type)
				}
				if (owned?.customOptions === undefined) {
					return []
				}
				const source = customChannel(owned.customOptions)
				return source === undefined ? [] : webhookHeaders(source.source)
			})

			const receive = Effect.fnUntraced(function* (
				headers: Readonly<Record<string, string>>,
				encoded: string,
			) {
				const owned = yield* binding
				if (owned === undefined) {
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
						{ ...address, nowMs: now, maxAgeMs: FORM_MESSAGE_MAX_AGE_MS },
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
					if (
						message === null ||
						message.sender !== owned.channel.space ||
						message.text.length > MAX_MESSAGE_TEXT_LENGTH
					) {
						return transport.acknowledgement
					}
					const admitted = yield* enqueue({
						deliveryId,
						thread: message.sender,
						text: message.text,
						receivedAt: now,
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
				const deliveries = yield* Effect.promise(() =>
					receiveChannelDeliveries(source, request, secret, { nowMs: now }),
				)
				if (deliveries === null) {
					return unauthorized
				}
				let queued = false
				for (const event of deliveries) {
					for (const message of event.messages) {
						if (message.text.length > MAX_MESSAGE_TEXT_LENGTH) {
							continue
						}
						const route = deliveryRoute(owned.channel, source, event, message)
						if (route === null) {
							continue
						}
						const file = channelImage(owned.channel.type, message.files ?? [])
						if (file === undefined && message.text === "") {
							continue
						}
						const text =
							file === undefined ? message.text : message.text.replaceAll(file.url, "[attachment]")
						const deliveryId =
							route.retrySeconds === undefined
								? route.deliveryId
								: yield* idempotentId(digest, "event", [owned.channel.id, route.deliveryId])
						const result = yield* enqueue(
							{
								deliveryId,
								thread: route.thread,
								text,
								receivedAt: now,
								...(file === undefined ? {} : { file }),
							},
							route.retrySeconds,
						)
						if (result.status !== 200) {
							return result
						}
						queued = true
					}
				}
				return queued ? accepted : ignored
			})
			return {
				create: (
					id: string,
					input: ChannelInput,
					secret: string,
					workspace: WorkspaceId,
					verificationToken: string | undefined,
					formOrigin: string | undefined,
				) =>
					reportDefects(
						Effect.orDie(create(id, input, secret, workspace, verificationToken, formOrigin)),
					),
				get: (workspace: WorkspaceId) =>
					reportDefects(
						Effect.orDie(
							Effect.map(binding, (owned) =>
								owned?.workspaceId === workspace ? owned.channel : null,
							),
						),
					),
				revoke: (workspace: WorkspaceId) =>
					reportDefects(
						Effect.orDie(
							hold.withPermits(1)(
								storage.transaction(
									Effect.gen(function* () {
										const owned = yield* binding
										if (owned === undefined) {
											return (yield* storage.get(REVOKED)) === workspace
										}
										if (owned.workspaceId !== workspace) {
											return false
										}
										yield* storage.put(REVOKED, workspace)
										yield* storage.delete(BINDING)
										return true
									}),
								),
							),
						),
					),
				challenge: (query: string) => reportDefects(Effect.orDie(challenge(query))),
				customVerificationHeaders: () => reportDefects(Effect.orDie(customVerificationHeaders)),
				receive: (headers: Readonly<Record<string, string>>, bytes: string) =>
					reportDefects(Effect.orDie(receive(headers, bytes))),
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
		const objects = yield* host.declare("InboundChannels", yield* channelObject)
		return {
			create: (id, input, secret, workspace, verificationToken) =>
				callPlacedObject<CreateChannelResult>(
					objects,
					id,
					"create",
					id,
					input,
					secret,
					workspace,
					verificationToken,
					formOrigin,
				),
			get: (id, workspace) =>
				callPlacedObject<InboundChannel | null>(objects, id, "get", workspace),
			revoke: (id, workspace) => callPlacedObject<boolean>(objects, id, "revoke", workspace),
			challenge: (id, query) => callPlacedObject<ChannelReply>(objects, id, "challenge", query),
			customVerificationHeaders: (id) =>
				callPlacedObject<ReadonlyArray<string>>(objects, id, "customVerificationHeaders"),
			receive: (id, headers, bytes) =>
				callPlacedObject<ChannelReply>(objects, id, "receive", headers, Base64.encode(bytes)),
		}
	}),
)
