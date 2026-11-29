import * as Schema from "effect/Schema"
import { NonEmptyString, WebhookEventType } from "./Schemas.ts"

export const DEFAULT_WEBHOOK_TOLERANCE_SECONDS = 300

export const WebhookEventData = Schema.Struct({
	type: WebhookEventType,
	id: Schema.String.annotate({ description: "ID of the resource the event is about" }),
	vault_id: Schema.optionalKey(
		Schema.String.annotate({ description: "Parent Vault, on vault_credential events" }),
	),
	automation_id: Schema.optionalKey(
		Schema.String.annotate({ description: "Parent Automation, on automation_run events" }),
	),
})
export type WebhookEventData = typeof WebhookEventData.Type

export const WebhookEventEnvelope = Schema.Struct({
	type: Schema.Literal("event"),
	id: Schema.String.annotate({
		description: "Event ID, the same on every delivery of this event",
	}),
	created_at: Schema.String.annotate({ description: "When the event happened, ISO 8601" }),
	data: WebhookEventData,
}).annotate({
	description: "Body of a webhook delivery. Fetch the resource from the API for its details.",
})
export type WebhookEventEnvelope = typeof WebhookEventEnvelope.Type

const decodeEnvelope = Schema.decodeUnknownSync(WebhookEventEnvelope)
const decodeRawEnvelope = Schema.decodeUnknownSync(Schema.JsonObject)
const decodeSignedEnvelope = Schema.decodeUnknownSync(
	Schema.Struct({
		type: Schema.Literal("event"),
		id: NonEmptyString,
		created_at: NonEmptyString,
		data: Schema.JsonObject,
	}),
)
const decodeEventIdentity = Schema.decodeUnknownSync(
	Schema.Struct({
		type: NonEmptyString,
		id: NonEmptyString,
	}),
)
const isWebhookEventType = Schema.is(WebhookEventType)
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

export interface VerifyWebhookOptions {
	readonly secret: string
	readonly nowSeconds?: number
	readonly toleranceSeconds?: number
}

export interface UnwrapWebhookOptions extends VerifyWebhookOptions {
	readonly allowUnknownEventTypes?: boolean | undefined
}

export interface UnknownWebhookEventEnvelope {
	readonly type: "unknown_event"
	readonly id: string
	readonly created_at: string
	readonly event_type: string
	readonly raw: Schema.JsonObject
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
): Promise<boolean> => {
	const webhookId = readHeader(headers, "webhook-id")
	const timestampRaw = readHeader(headers, "webhook-timestamp")
	const signatureHeader = readHeader(headers, "webhook-signature")
	if (
		webhookId === null ||
		webhookId.length === 0 ||
		timestampRaw === null ||
		signatureHeader === null
	) {
		return false
	}
	const timestampText = timestampRaw.trim()
	if (!/^\d+$/u.test(timestampText)) {
		return false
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
		return false
	}
	const keyBytes = decodeSecretKeyBytes(options.secret)
	if (keyBytes === null) {
		return false
	}
	const prefixBytes = utf8.encode(`${webhookId}.${timestampText}.`)
	const bodyBytes = typeof payload === "string" ? utf8.encode(payload) : payload
	const signedBytes = new Uint8Array(new ArrayBuffer(prefixBytes.byteLength + bodyBytes.byteLength))
	signedBytes.set(prefixBytes, 0)
	signedBytes.set(bodyBytes, prefixBytes.byteLength)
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
			return true
		}
	}
	return false
}

/**
 * Verifies the Standard Webhooks signature and replay window, then decodes and
 * returns the typed webhook event envelope.
 */
export function unwrapWebhookEvent(
	payload: string | Uint8Array,
	headers: WebhookHeaderBag,
	options: UnwrapWebhookOptions & { readonly allowUnknownEventTypes?: false | undefined },
): Promise<WebhookEventEnvelope>
export function unwrapWebhookEvent(
	payload: string | Uint8Array,
	headers: WebhookHeaderBag,
	options: UnwrapWebhookOptions,
): Promise<WebhookEventEnvelope | UnknownWebhookEventEnvelope>
export async function unwrapWebhookEvent(
	payload: string | Uint8Array,
	headers: WebhookHeaderBag,
	options: UnwrapWebhookOptions,
): Promise<WebhookEventEnvelope | UnknownWebhookEventEnvelope> {
	const valid = await verifyWebhookSignature(payload, headers, options)
	if (!valid) {
		throw new Error("Invalid webhook signature or expired timestamp.")
	}
	const text =
		typeof payload === "string"
			? payload
			: new TextDecoder("utf-8", { fatal: true }).decode(payload)
	const json: unknown = JSON.parse(text)
	if (options.allowUnknownEventTypes !== true) {
		return decodeEnvelope(json)
	}
	const raw = decodeRawEnvelope(json)
	const signed = decodeSignedEnvelope(raw)
	const identity = decodeEventIdentity(signed.data)
	return isWebhookEventType(identity.type)
		? decodeEnvelope(json)
		: {
				type: "unknown_event",
				id: signed.id,
				created_at: signed.created_at,
				event_type: identity.type,
				raw,
			}
}
