import { CheckfuConfigError, TaggedError } from "./ErrorClasses.ts"
import { isJsonObject } from "./JsonParse.ts"
import type { JsonObject } from "./JsonParse.ts"
import type { JsonWebhookEventType as WebhookEventType } from "./generated/FetchBindings.ts"
import { WEBHOOK_EVENT_TYPES } from "./WebhookEventTypes.ts"

export const DEFAULT_WEBHOOK_TOLERANCE_SECONDS = 300

export const STANDARD_WEBHOOK_HEADERS = {
	id: "webhook-id",
	timestamp: "webhook-timestamp",
	signature: "webhook-signature",
} as const

const CHANNEL_DELIVERY_FAILED = "inbound_channel.delivery_failed"

const SESSION_TURN_EVENTS = [
	"session.status_run_started",
	"session.status_idled",
	"session.status_terminated",
	"session.outputs_recorded",
] as const
type SessionTurnEvent = (typeof SESSION_TURN_EVENTS)[number]

const isSessionTurnEvent = (type: string): type is SessionTurnEvent =>
	SESSION_TURN_EVENTS.some((name) => name === type)

const KNOWN_EVENT_TYPES: ReadonlySet<string> = new Set(WEBHOOK_EVENT_TYPES)

const isWebhookEventType = (value: string): value is WebhookEventType =>
	KNOWN_EVENT_TYPES.has(value)

const isNonEmptyText = (value: unknown): value is string =>
	typeof value === "string" && value.length > 0

const isIndex = (value: unknown): value is number =>
	typeof value === "number" && Number.isSafeInteger(value) && value >= 0

const isJson = (value: unknown): value is WebhookJson => {
	if (value === null || typeof value === "string" || typeof value === "boolean") {
		return true
	}
	if (typeof value === "number") {
		return Number.isFinite(value)
	}
	if (Array.isArray(value)) {
		return value.every(isJson)
	}
	return isJsonObject(value) && Object.values(value).every(isJson)
}

const optionalText = (data: JsonObject, key: string) => {
	const value = data[key]
	return value === undefined ? {} : typeof value === "string" ? { [key]: value } : undefined
}

/** The event a delivery carries; fields outside the envelope are dropped, and an unknown event keeps its `data` as sent. */
const decodeEvent = (json: unknown): WebhookEvent | undefined => {
	if (
		!isJsonObject(json) ||
		json["type"] !== "event" ||
		!isNonEmptyText(json["id"]) ||
		!isNonEmptyText(json["created_at"])
	) {
		return undefined
	}
	const data = json["data"]
	if (!isJsonObject(data) || !isNonEmptyText(data["type"]) || !isNonEmptyText(data["id"])) {
		return undefined
	}
	const { type } = data
	const envelope = { type: "event", id: json["id"], created_at: json["created_at"] } as const
	if (!isWebhookEventType(type)) {
		if (!Object.values(data).every(isJson)) {
			return undefined
		}
		return { ...envelope, data: { ...data, type, id: data["id"] } }
	}
	if (type === CHANNEL_DELIVERY_FAILED) {
		const conversation = optionalText(data, "conversation_id")
		const reason = data["reason"]
		return isNonEmptyText(reason) && conversation !== undefined
			? { ...envelope, data: { type, id: data["id"], reason, ...conversation } }
			: undefined
	}
	const id = data["id"]
	if (type === "workspace.checkpoint") {
		const turn = data["turn"]
		return isIndex(turn) ? { ...envelope, data: { type, id, turn } } : undefined
	}
	if (isSessionTurnEvent(type)) {
		const turn = data["turn"]
		return turn === undefined || isIndex(turn)
			? { ...envelope, data: { type, id, ...(turn === undefined ? {} : { turn }) } }
			: undefined
	}
	if (type === "workspace.restored") {
		const commit_id = data["commit_id"]
		const restored_from = data["restored_from"]
		return isNonEmptyText(commit_id) && isNonEmptyText(restored_from)
			? { ...envelope, data: { type, id, commit_id, restored_from } }
			: undefined
	}
	if (type === "model.retiring") {
		const { model, retires_on, replaced_by } = data
		return isNonEmptyText(model) && isNonEmptyText(retires_on) && isNonEmptyText(replaced_by)
			? { ...envelope, data: { type, id, model, retires_on, replaced_by } }
			: undefined
	}
	if (type === "webhook.disabled") {
		const { reason } = data
		return isNonEmptyText(reason) ? { ...envelope, data: { type, id, reason } } : undefined
	}
	if (type === "inbound_channel.identity_created") {
		const { identity_id } = data
		return isNonEmptyText(identity_id)
			? { ...envelope, data: { type, id, identity_id } }
			: undefined
	}
	if (type === "session.forked") {
		const forked_from_session_id = data["forked_from_session_id"]
		const at_seq = data["at_seq"]
		if (!isNonEmptyText(forked_from_session_id) || (at_seq !== undefined && !isIndex(at_seq))) {
			return undefined
		}
		return {
			...envelope,
			data: { type, id, forked_from_session_id, ...(at_seq === undefined ? {} : { at_seq }) },
		}
	}
	const vault = optionalText(data, "vault_id")
	const automation = optionalText(data, "automation_id")
	if (vault === undefined || automation === undefined) {
		return undefined
	}
	return { ...envelope, data: { type, id, ...vault, ...automation } }
}

const utf8 = new TextEncoder()

export type WebhookHeaderBag =
	| Headers
	| Readonly<Record<string, string | ReadonlyArray<string> | undefined>>

const isHeadersBag = (headers: WebhookHeaderBag): headers is Headers =>
	"get" in headers && typeof headers.get === "function"

const readHeader = (headers: WebhookHeaderBag, name: string): string | null => {
	if (isHeadersBag(headers)) {
		return headers.get(name)
	}
	const target = name.toLowerCase()
	for (const [key, value] of Object.entries(headers)) {
		if (key.toLowerCase() === target) {
			if (typeof value === "string") {
				return value
			}
			if (Array.isArray(value) && typeof value[0] === "string") {
				return value[0]
			}
		}
	}
	return null
}

const decodeBase64 = (encoded: string): Uint8Array<ArrayBuffer> | null => {
	try {
		const binary = atob(encoded)
		const out = new Uint8Array(new ArrayBuffer(binary.length))
		for (let index = 0; index < binary.length; index++) {
			out[index] = binary.charCodeAt(index)
		}
		return out
	} catch {
		return null
	}
}

const decodeSecretKeyBytes = (secret: string): Uint8Array<ArrayBuffer> | null => {
	const raw = secret.startsWith("whsec_") ? secret.slice("whsec_".length) : secret
	if (raw.length === 0) {
		return null
	}
	const bytes = decodeBase64(raw)
	return bytes !== null && bytes.byteLength > 0 ? bytes : null
}

const signingBytes = (payload: string | Uint8Array, id: string, timestamp: string) => {
	const prefix = utf8.encode(`${id}.${timestamp}.`)
	const body = typeof payload === "string" ? utf8.encode(payload) : payload
	const result = new Uint8Array(new ArrayBuffer(prefix.byteLength + body.byteLength))
	result.set(prefix)
	result.set(body, prefix.byteLength)
	return result
}

export const signWebhookBody = async (
	payload: string,
	id: string,
	timestamp: number,
	secret: string,
): Promise<Headers> => {
	const bytes = decodeSecretKeyBytes(secret)
	if (
		bytes === null ||
		!secret.startsWith("whsec_") ||
		bytes.byteLength < 24 ||
		bytes.byteLength > 64 ||
		!Number.isSafeInteger(timestamp) ||
		timestamp < 1 ||
		!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u.test(id)
	) {
		throw new TypeError("Choose a valid Standard Webhooks key, delivery ID and timestamp.")
	}
	const key = await crypto.subtle.importKey(
		"raw",
		bytes,
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	)
	const mac = await crypto.subtle.sign("HMAC", key, signingBytes(payload, id, String(timestamp)))
	return new Headers({
		"content-type": "application/json",
		[STANDARD_WEBHOOK_HEADERS.id]: id,
		[STANDARD_WEBHOOK_HEADERS.timestamp]: String(timestamp),
		[STANDARD_WEBHOOK_HEADERS.signature]: "v1," + btoa(String.fromCharCode(...new Uint8Array(mac))),
	})
}

export interface VerifyWebhookOptions {
	readonly secret: string
	readonly nowSeconds?: number
	readonly toleranceSeconds?: number
}

export type WebhookJson =
	| string
	| number
	| boolean
	| null
	| ReadonlyArray<WebhookJson>
	| { readonly [key: string]: WebhookJson }

type EventDataWithFields =
	| { readonly type: "workspace.checkpoint"; readonly turn: number }
	| {
			readonly type: SessionTurnEvent
			/** The turn the event is about. Missing when the Session was archived, and from older servers. */
			readonly turn?: number
	  }
	| {
			/** An Agent, named by `id`, runs on or falls back to a model that retires in 30 or 7 days. */
			readonly type: "model.retiring"
			readonly model: string
			/** The last day the model's provider serves it, as `YYYY-MM-DD`. */
			readonly retires_on: string
			readonly replaced_by: string
	  }
	| {
			readonly type: "workspace.restored"
			readonly commit_id: string
			readonly restored_from: string
	  }
	| {
			/** A Webhook, named by `id`, was turned off because its deliveries failed. */
			readonly type: "webhook.disabled"
			/** `redirect` or `sustained_failure`; a newer server may send another. */
			readonly reason: string
	  }
	| {
			readonly type: "inbound_channel.identity_created"
			/** The channel identity that links the sender to Vaults. */
			readonly identity_id: string
	  }
	| {
			readonly type: "session.forked"
			readonly forked_from_session_id: string
			readonly at_seq?: number
	  }

/** The body of a delivery whose event type this SDK version knows. */
export interface KnownWebhookEvent {
	readonly type: "event"
	readonly id: string
	readonly created_at: string
	readonly data: {
		readonly id: string
		readonly vault_id?: string
		readonly automation_id?: string
	} & (
		| EventDataWithFields
		| {
				readonly type: Exclude<
					WebhookEventType,
					typeof CHANNEL_DELIVERY_FAILED | EventDataWithFields["type"]
				>
		  }
	)
}

/** The body of a delivery saying an inbound channel dropped a message or could not send a reply. */
export interface InboundChannelDeliveryFailedEvent extends Omit<KnownWebhookEvent, "data"> {
	readonly data: Omit<KnownWebhookEvent["data"], "type" | "id"> & {
		readonly type: typeof CHANNEL_DELIVERY_FAILED
		/** The inbound channel. */
		readonly id: string
		/**
		 * Why. For a reply: `reply_refused` (the vendor turned it down), `reply_throttled` or
		 * `reply_unavailable` (the vendor kept putting it off), `reply_unconfirmed` (no answer came back,
		 * so it may have arrived). For a turn: `turn_failed` (it failed, reached a limit or was stopped
		 * before it finished, by a restart or because its session was archived). For either direction:
		 * `credential_unavailable`. For a message from the chat: `message_expired` (it could not be
		 * handed over in time), `message_too_long` (over 16,384 characters), `session_unavailable`,
		 * `agent_archived`, `workspace_paused`.
		 */
		readonly reason: string
		/** The stored conversation the message belongs to, when there is one. */
		readonly conversation_id?: string
	}
}

export interface UnknownWebhookEvent {
	readonly type: "event"
	readonly id: string
	readonly created_at: string
	readonly data: {
		readonly type: string
		readonly id: string
		readonly [key: string]: WebhookJson
	}
}

/** A known event, or one added to the API after this SDK version, returned with its `data` as sent. */
export type WebhookEvent =
	| KnownWebhookEvent
	| InboundChannelDeliveryFailedEvent
	| UnknownWebhookEvent

export class WebhookVerificationError extends TaggedError("WebhookVerificationError")<{
	readonly message: string
	readonly cause?: unknown
}> {}

/** Why a delivery cannot be trusted, for the receiver's developer. Undefined when it can. */
const signatureProblem = async (
	payload: string | Uint8Array,
	headers: WebhookHeaderBag,
	options: VerifyWebhookOptions,
): Promise<string | undefined> => {
	if (typeof payload !== "string" && !ArrayBuffer.isView(payload)) {
		throw new CheckfuConfigError({
			message:
				"Pass the webhook body as it was received: a string or a Uint8Array. A parsed body cannot be verified.",
		})
	}
	const webhookId = readHeader(headers, STANDARD_WEBHOOK_HEADERS.id)
	const timestampRaw = readHeader(headers, STANDARD_WEBHOOK_HEADERS.timestamp)
	const signatureHeader = readHeader(headers, STANDARD_WEBHOOK_HEADERS.signature)
	if (
		webhookId === null ||
		webhookId.length === 0 ||
		timestampRaw === null ||
		signatureHeader === null
	) {
		return `Missing webhook header. A delivery has ${Object.values(STANDARD_WEBHOOK_HEADERS).join(", ")}.`
	}
	const timestampText = timestampRaw.trim()
	if (!/^\d+$/u.test(timestampText)) {
		return "The webhook timestamp is not a number of seconds."
	}
	const timestampSeconds = Number(timestampText)
	const nowSeconds = options.nowSeconds ?? Math.floor(Date.now() / 1000)
	const toleranceSeconds = options.toleranceSeconds ?? DEFAULT_WEBHOOK_TOLERANCE_SECONDS
	if (
		!Number.isFinite(timestampSeconds) ||
		!Number.isFinite(nowSeconds) ||
		!Number.isFinite(toleranceSeconds) ||
		toleranceSeconds < 0 ||
		Math.abs(nowSeconds - timestampSeconds) > toleranceSeconds
	) {
		return `Expired webhook timestamp: ${timestampText} is not within ${toleranceSeconds} seconds of this machine's time, ${nowSeconds}.`
	}
	const keyBytes = decodeSecretKeyBytes(options.secret)
	if (keyBytes === null) {
		return "Invalid webhook signing secret. Use the whsec_ value returned when the webhook was created or its secret rotated."
	}
	const signedBytes = signingBytes(payload, webhookId, timestampText)
	const cryptoKey = await crypto.subtle.importKey(
		"raw",
		keyBytes,
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["verify"],
	)
	for (const token of signatureHeader.trim().split(/\s+/u)) {
		if (!token.startsWith("v1,")) {
			continue
		}
		const candidate = decodeBase64(token.slice(3))
		if (candidate === null) {
			continue
		}
		const valid = await crypto.subtle.verify("HMAC", cryptoKey, candidate, signedBytes)
		if (valid) {
			return undefined
		}
	}
	return "Invalid webhook signature. Check that the secret is this webhook's, and pass the body exactly as it was received."
}

/**
 * Verifies a Standard Webhooks HMAC-SHA256 signature (`v1,<base64>`) and checks
 * timestamp freshness (5-minute replay window by default). Supports multiple
 * space-separated signatures emitted during signing secret rotation grace periods.
 */
export const verifyWebhookSignature = async (
	payload: string | Uint8Array,
	headers: WebhookHeaderBag,
	options: VerifyWebhookOptions,
): Promise<boolean> => (await signatureProblem(payload, headers, options)) === undefined

/**
 * Verifies the Standard Webhooks signature and replay window, then decodes the event.
 * Event types this SDK version does not know are returned with their `data` as sent.
 */
export const unwrapWebhookEvent = async (
	payload: string | Uint8Array,
	headers: WebhookHeaderBag,
	options: VerifyWebhookOptions,
): Promise<WebhookEvent> => {
	const problem = await signatureProblem(payload, headers, options)
	if (problem !== undefined) {
		throw new WebhookVerificationError({ message: problem })
	}
	try {
		const text =
			typeof payload === "string"
				? payload
				: new TextDecoder("utf-8", { fatal: true }).decode(payload)
		const event = decodeEvent(JSON.parse(text))
		if (event === undefined) {
			throw new TypeError("The event does not match the webhook envelope.")
		}
		return event
	} catch (error) {
		throw new WebhookVerificationError({
			message: "Malformed webhook event payload.",
			cause: error,
		})
	}
}
