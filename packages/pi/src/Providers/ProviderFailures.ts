import type { AssistantMessage } from "@earendil-works/pi-ai"
import { appendAssistantMessageDiagnostic } from "@earendil-works/pi-ai/utils/diagnostics"
import { truncateText } from "../Protocol/TextBounds.ts"
import { findProvider } from "./Providers.ts"

export const PROVIDER_FAILURE_MESSAGE = "The model provider returned an error."

const MAX_PROVIDER_FAILURE_TEXT_LENGTH = 500

export type ProviderFailureType =
	| "model_rate_limited_error"
	| "model_overloaded_error"
	| "model_request_failed_error"
	| "model_stream_idle"
	| "prompt_too_long"
	| "billing_error"
	| "model_authentication_error"
	| "harness_unavailable"

export interface ProviderFailure {
	readonly error_type: ProviderFailureType
	readonly retryable: boolean
	readonly message: string
}

interface ProviderFailureInput {
	readonly status?: number | undefined
	/** The provider's own error type or code, when its answer was read apart from the error text. */
	readonly errorType?: string | undefined
	readonly errorMessage?: string | undefined
	readonly retryAfterMs?: number | undefined
	readonly provider: string
}

const LEADING_STATUS = /^\s*(?:[^\n:]{0,80}?\((\d{3})\)\s*:|(\d{3})(?=[\s:]))/
/** Provider error types and codes that say the account cannot pay for the request. */
const BILLING_TYPES: ReadonlySet<string> = new Set([
	"billing_error",
	"billing_hard_limit_reached",
	"billing_not_active",
	"insufficient_quota",
])
/** Provider error types and codes for a limit that lifts by itself, whatever its message says. */
const RATE_LIMIT_TYPES: ReadonlySet<string> = new Set([
	"rate_limit_error",
	"rate_limit_exceeded",
	"resource_exhausted",
])
// A billing word counts as a word of the sentence, not inside a name the sentence quotes.
const BILLING_TEXT =
	/(?<![\w-])(?:credits?|billing|quota)(?![\w-])|insufficient[_ ](?:funds|balance|quota)|payment[_ ]required/i
const RATE_LIMIT_BILLING_TEXT = /(?<![\w-])(?:credits?|billing)(?![\w-])|insufficient_quota/i
const OVERLOADED_TEXT = /overloaded/i
/** What the provider SDKs and the Workers runtime say when a response stops before its end. */
const BROKEN_OFF_TEXT =
	/^terminated(?::|$)|\bstream ended (?:before|without)\b|^network connection lost\.?(?::|$)/i
/** What the provider SDKs say when no answer came, before the cause that the runtime names. */
const NO_CONNECTION_TEXT = /^connection error\.?(?::\s*|$)/i
const HTML_PAGE = /^\s*(?:\d{3}\s+)?<(?:!doctype\s+html|html)\b/i
const HTML_TITLE = /<title[^>]*>([^<]+)<\/title>/i
/** How a router that answers 400 names a model it does not have. */
const UNKNOWN_MODEL_TEXT = /\bis not a valid model\b/i

const isHttpStatus = (status: number | undefined): status is number =>
	status !== undefined && Number.isInteger(status) && status >= 100 && status <= 599

const statusFromErrorMessage = (errorMessage: string | undefined): number | undefined => {
	const match = errorMessage === undefined ? null : LEADING_STATUS.exec(errorMessage)
	const status = Number(match?.[1] ?? match?.[2])
	return isHttpStatus(status) && status >= 400 ? status : undefined
}

const stripStatusPrefix = (text: string): string => text.replace(LEADING_STATUS, "")

const messageOf = (value: unknown): string | undefined => {
	if (typeof value !== "object" || value === null) {
		return undefined
	}
	const record = value as { readonly message?: unknown; readonly error?: unknown }
	if (typeof record.error === "string" && record.error.trim().length > 0) {
		return record.error
	}
	const nested = messageOf(record.error)
	if (nested !== undefined) {
		return nested
	}
	return typeof record.message === "string" && record.message.trim().length > 0
		? record.message
		: undefined
}

const TOKEN = /^[\w.-]{1,100}$/

const named =
	(kinds: ReadonlySet<string>) =>
	(name: string): boolean =>
		kinds.has(name.toLowerCase())

const errorTypeOf = (value: unknown): string | undefined => {
	const error =
		typeof value === "object" && value !== null ? (value as { error?: unknown }).error : null
	if (typeof error !== "object" || error === null) {
		return undefined
	}
	const { type, code, status } = error as { type?: unknown; code?: unknown; status?: unknown }
	const names = [type, code, status].filter(
		(name): name is string => typeof name === "string" && TOKEN.test(name),
	)
	return names.find(named(BILLING_TYPES)) ?? names.find(named(RATE_LIMIT_TYPES)) ?? names[0]
}

const fromJson = <A>(text: string, read: (body: unknown) => A | undefined): A | undefined => {
	const start = text.indexOf("{")
	const end = text.lastIndexOf("}")
	if (start < 0 || end <= start) {
		return undefined
	}
	try {
		return read(JSON.parse(text.slice(start, end + 1)))
	} catch {
		return undefined
	}
}

const fromBody = <A>(text: string, read: (body: unknown) => A | undefined): A | undefined =>
	fromJson(text, read) ?? fromJson(text.split("\n", 1)[0] ?? "", read)

/**
 * The provider's own name for the error in the JSON body of its answer: its type, code or status
 * name (`rate_limit_error`). A billing name wins over a rate limit name, and either over the rest.
 */
export const providerErrorType = (text: string): string | undefined => fromBody(text, errorTypeOf)

/** What the provider itself said: the message of its JSON body, else the text after the status. */
const ownMessage = (errorMessage: string): string => {
	const text = stripStatusPrefix(errorMessage)
	return fromBody(text, messageOf) ?? text
}

/** A proxy in front of a provider answers with a page; its title is the part a person can use. */
const readable = (text: string): string => {
	if (!HTML_PAGE.test(text)) {
		return text
	}
	const title = HTML_TITLE.exec(text)?.[1]?.trim()
	return `an HTML page${title ? ` titled "${title}"` : ""} instead of an error message`
}

export const redactProviderErrorText = (errorMessage: string | undefined): string => {
	if (errorMessage === undefined) {
		return ""
	}
	const redacted = readable(ownMessage(errorMessage))
		.replaceAll(/\bbearer\s+[^\s"',;]+/gi, "Bearer [redacted]")
		.replaceAll(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{6,}/g, "[redacted]")
		.replaceAll(/\bAIza[0-9A-Za-z_-]{20,}/g, "[redacted]")
		.replaceAll(/\b([\w-]*key)=[^&\s"',;]+/gi, "$1=[redacted]")
		.replaceAll(/\b(https?:\/\/[^\s?#"']+)[?#][^\s"']*/gi, "$1")
		.replaceAll(/\s+/g, " ")
		.trim()
	return truncateText(redacted, MAX_PROVIDER_FAILURE_TEXT_LENGTH)
}

const failureKind = (
	status: number | undefined,
	type: string | undefined,
	text: string,
): Pick<ProviderFailure, "error_type" | "retryable"> => {
	// The provider's own type decides; its words are read only when the type does not say.
	const words = type !== undefined && RATE_LIMIT_TYPES.has(type) ? "" : ownMessage(text)
	if (type !== undefined && BILLING_TYPES.has(type)) {
		return { error_type: "billing_error", retryable: false }
	}
	if (status === 429) {
		return RATE_LIMIT_BILLING_TEXT.test(words)
			? { error_type: "billing_error", retryable: false }
			: { error_type: "model_rate_limited_error", retryable: true }
	}
	if (status === 402 || (status !== undefined && status < 500 && BILLING_TEXT.test(words))) {
		return { error_type: "billing_error", retryable: false }
	}
	if (status === 529 || (status === 503 && OVERLOADED_TEXT.test(text))) {
		return { error_type: "model_overloaded_error", retryable: true }
	}
	if (status === 401 || status === 403) {
		return { error_type: "model_authentication_error", retryable: false }
	}
	if (status === undefined) {
		if (BILLING_TEXT.test(words)) {
			return { error_type: "billing_error", retryable: false }
		}
		if (OVERLOADED_TEXT.test(text)) {
			return { error_type: "model_overloaded_error", retryable: true }
		}
		return { error_type: "model_request_failed_error", retryable: true }
	}
	return { error_type: "model_request_failed_error", retryable: status === 408 || status >= 500 }
}

/** Says a wait of a minute or more; a shorter one is over before anyone reads it. */
const askedToWait = (ms: number | undefined): string => {
	const minutes = Math.ceil((ms ?? 0) / 60_000)
	if (ms === undefined || ms < 60_000) {
		return ""
	}
	const hours = Math.ceil(minutes / 60)
	const wait = minutes >= 120 ? `${hours} hours` : minutes === 1 ? "1 minute" : `${minutes} minutes`
	return ` (asks to wait ${wait})`
}

const classifyProviderFailure = (input: ProviderFailureInput): ProviderFailure => {
	const status = isHttpStatus(input.status)
		? input.status
		: statusFromErrorMessage(input.errorMessage)
	const said = redactProviderErrorText(input.errorMessage)
	const unconnected = status === undefined && NO_CONNECTION_TEXT.test(said)
	const text = unconnected ? said.replace(NO_CONNECTION_TEXT, "") : said
	const type = input.errorType ?? providerErrorType(input.errorMessage ?? "")
	const kind = failureKind(status, type?.toLowerCase(), input.errorMessage ?? "")
	if (status === undefined && said.length === 0) {
		return { ...kind, message: PROVIDER_FAILURE_MESSAGE }
	}
	const name = findProvider(input.provider)?.name ?? input.provider
	const head =
		status !== undefined
			? `${name} returned ${status}`
			: unconnected
				? `The connection to ${name} failed`
				: BROKEN_OFF_TEXT.test(text)
					? `${name}'s answer broke off before it was complete`
					: `${name} request failed`
	const wait = askedToWait(input.retryAfterMs)
	const end = text.length === 0 && wait === "" ? "." : ""
	return { ...kind, message: `${head}${text.length === 0 ? "" : `: ${text}`}${wait}${end}` }
}

const PROVIDER_STATUS_DIAGNOSTIC = "checkfu.provider_status"
const SPEND_CAP_DIAGNOSTIC = "checkfu.spend_cap"
const PROVIDER_FAILURE_DIAGNOSTIC = "checkfu.provider_failure"

const FAILURE_TYPES: ReadonlySet<string> = new Set<ProviderFailureType>([
	"model_rate_limited_error",
	"model_overloaded_error",
	"model_request_failed_error",
	"model_stream_idle",
	"billing_error",
	"model_authentication_error",
	"harness_unavailable",
])

/**
 * Milliseconds a failed response asks to wait: `retry-after-ms`, else `Retry-After` as delay
 * seconds, whole or fractional, or as an HTTP date.
 */
export const retryAfterMs = (headers: Pick<Headers, "get">, now: number): number | undefined => {
	const ms = headers.get("retry-after-ms")?.trim() ?? ""
	const exact = ms === "" ? Number.NaN : Number(ms)
	if (Number.isFinite(exact) && exact >= 0) {
		return Math.ceil(exact)
	}
	const value = headers.get("retry-after")?.trim() ?? ""
	if (value === "") {
		return undefined
	}
	const seconds = Number(value)
	if (!Number.isNaN(seconds)) {
		return Number.isFinite(seconds) && seconds >= 0 ? Math.ceil(seconds * 1000) : undefined
	}
	const date = Date.parse(value)
	return Number.isNaN(date) ? undefined : Math.max(0, date - now)
}

export const withProviderStatus = (
	message: AssistantMessage,
	status: number,
	retryAfter?: number,
	errorType?: string,
): void => {
	appendAssistantMessageDiagnostic(message, {
		type: PROVIDER_STATUS_DIAGNOSTIC,
		timestamp: Date.now(),
		details: {
			status,
			...(retryAfter === undefined ? {} : { retry_after_ms: retryAfter }),
			...(errorType === undefined ? {} : { provider_error_type: errorType }),
		},
	})
}

export const withProviderFailure = (message: AssistantMessage, failure: ProviderFailure): void => {
	appendAssistantMessageDiagnostic(message, {
		type: PROVIDER_FAILURE_DIAGNOSTIC,
		timestamp: Date.now(),
		details: { ...failure },
	})
}

/** Marks a failed request of a turn that a spend cap holds. `unpriced`: what the request cost is unknown. */
export const withSpendCap = (message: AssistantMessage, unpriced = false): void => {
	appendAssistantMessageDiagnostic(message, {
		type: SPEND_CAP_DIAGNOSTIC,
		timestamp: Date.now(),
		details: { unpriced },
	})
}

/** Tests whether a spend cap holds the turn of a failed request. */
export const isUnderSpendCap = (message: AssistantMessage): boolean =>
	message.diagnostics?.some((diagnostic) => diagnostic.type === SPEND_CAP_DIAGNOSTIC) === true

const diagnosticDetails = (message: AssistantMessage, type: string) =>
	message.diagnostics?.findLast((diagnostic) => diagnostic.type === type)?.details

/** Tests whether a request may have cost something unknown under a spend cap, which another one could then pass. */
export const isUnpricedUnderSpendCap = (message: AssistantMessage): boolean =>
	diagnosticDetails(message, SPEND_CAP_DIAGNOSTIC)?.unpriced === true

/** The wait a failed provider response asked for with `Retry-After`. */
export const providerRetryAfterMs = (message: AssistantMessage): number | undefined => {
	const wait = diagnosticDetails(message, PROVIDER_STATUS_DIAGNOSTIC)?.retry_after_ms
	return typeof wait === "number" && Number.isFinite(wait) && wait >= 0 ? wait : undefined
}

const isFailureType = (value: string): value is ProviderFailureType => FAILURE_TYPES.has(value)

const recordedFailure = (message: AssistantMessage): ProviderFailure | undefined => {
	const details = diagnosticDetails(message, PROVIDER_FAILURE_DIAGNOSTIC)
	const { error_type, retryable, message: text } = details ?? {}
	return typeof error_type === "string" &&
		isFailureType(error_type) &&
		typeof retryable === "boolean" &&
		typeof text === "string" &&
		text.length > 0
		? { error_type, retryable, message: text }
		: undefined
}

export const providerFailureOf = (message: AssistantMessage): ProviderFailure => {
	const recorded = recordedFailure(message)
	if (recorded !== undefined) {
		return recorded
	}
	const { status, provider_error_type: type } =
		diagnosticDetails(message, PROVIDER_STATUS_DIAGNOSTIC) ?? {}
	return classifyProviderFailure({
		status: typeof status === "number" ? status : undefined,
		errorType: typeof type === "string" ? type : undefined,
		errorMessage: message.errorMessage,
		retryAfterMs: providerRetryAfterMs(message),
		provider: message.provider,
	})
}

export const providerFailureStatus = (message: AssistantMessage): number | undefined => {
	for (const type of [PROVIDER_FAILURE_DIAGNOSTIC, PROVIDER_STATUS_DIAGNOSTIC]) {
		const status = diagnosticDetails(message, type)?.status
		if (typeof status === "number" && isHttpStatus(status)) {
			return status
		}
	}
	return statusFromErrorMessage(message.errorMessage)
}

/** The provider does not know the model, or does not offer it to the key. */
export const isModelUnavailable = (message: AssistantMessage): boolean => {
	const failure = providerFailureOf(message)
	return (
		failure.error_type === "model_request_failed_error" &&
		(providerFailureStatus(message) === 404 || UNKNOWN_MODEL_TEXT.test(failure.message))
	)
}

/** The answer stopped before its end. */
export const isBrokenOff = (message: AssistantMessage): boolean =>
	providerFailureStatus(message) === undefined && BROKEN_OFF_TEXT.test(message.errorMessage ?? "")

/** Permanent failures keep no error text, so the durable retry never repeats them. */
export const settleProviderFailure = (message: AssistantMessage): void => {
	const failure = providerFailureOf(message)
	const status = providerFailureStatus(message)
	appendAssistantMessageDiagnostic(message, {
		type: PROVIDER_FAILURE_DIAGNOSTIC,
		timestamp: Date.now(),
		details: { ...failure, ...(status === undefined ? {} : { status }) },
	})
	if (!failure.retryable) {
		delete message.errorMessage
	}
}
