import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import {
	DEFAULT_WORKSPACE_ID,
	MAX_WEBHOOK_DESCRIPTION_LENGTH,
	MAX_WEBHOOK_EVENT_TYPES,
	MAX_WEBHOOK_URL_LENGTH,
	NonEmptyString,
	NonNegativeInt,
	PositiveInt,
	WebhookFilters,
} from "@checkfu/sdk/Schemas"

export const WebhookEndpointState = Schema.Struct({
	status: Schema.Literals([
		"",
		"active",
		"paused",
		"disabled_redirect",
		"disabled_sustained_failure",
		"deleted",
	]),
	workspace_id: Schema.String.pipe(
		Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_WORKSPACE_ID)),
	),
	url: Schema.String,
	description: Schema.String,
	event_types: Schema.String,
	definition_revision: NonNegativeInt,
	secret_revision: NonNegativeInt,
	secret_salt: Schema.String,
	previous_secret_revision: NonNegativeInt,
	previous_secret_salt: Schema.String,
	previous_secret_expires_at: NonNegativeInt,
	failure_window_started_at: NonNegativeInt,
	last_failure_at: NonNegativeInt,
	consecutive_failures: NonNegativeInt,
	created_at: NonNegativeInt,
	updated_at: NonNegativeInt,
})
export type WebhookEndpointState = typeof WebhookEndpointState.Type

export {
	MAX_WEBHOOK_DESCRIPTION_LENGTH,
	MAX_WEBHOOK_EVENT_TYPES,
	MAX_WEBHOOK_URL_LENGTH,
	NonEmptyString,
	NonNegativeInt,
	PositiveInt,
}

export const WEBHOOK_SECRET_ROTATION_GRACE_MS = 86_400_000
export const SUSTAINED_FAILURE_DISABLE_WINDOW_MS = 86_400_000
export const WEBHOOK_SECRET_SALT_MAX_LENGTH = 128
export const WEBHOOK_EVENT_FILTERS_MAX_LENGTH = 4096

export const WebhookUrl = NonEmptyString.check(Schema.isMaxCodePoints(MAX_WEBHOOK_URL_LENGTH))
export const WebhookDescription = Schema.String.check(
	Schema.isMaxCodePoints(MAX_WEBHOOK_DESCRIPTION_LENGTH),
)
export const WebhookEventFilterList = NonEmptyString.check(
	Schema.isMaxLength(WEBHOOK_EVENT_FILTERS_MAX_LENGTH),
)
export const WebhookSecretSalt = NonEmptyString.check(
	Schema.isMaxLength(WEBHOOK_SECRET_SALT_MAX_LENGTH),
)

export const WebhookOutcomeKind = Schema.Literals(["delivered", "redirect", "failed"])
export type WebhookOutcomeKind = typeof WebhookOutcomeKind.Type

export const WebhookDisableReason = Schema.Literals(["redirect", "sustained_failure"])
export type WebhookDisableReason = typeof WebhookDisableReason.Type

export const encodeWebhookEventTypes = (eventTypes: ReadonlyArray<string>): string => {
	const unique = new Set<string>()
	for (const raw of eventTypes) {
		const trimmed = raw.trim()
		if (trimmed.length > 0) {
			unique.add(trimmed)
		}
	}
	return Array.from(unique).join(",")
}

export const decodeWebhookEventTypes = (encoded: string): ReadonlyArray<string> => {
	if (encoded.length === 0) {
		return []
	}
	const out: Array<string> = []
	for (const raw of encoded.split(",")) {
		const trimmed = raw.trim()
		if (trimmed.length > 0) {
			out.push(trimmed)
		}
	}
	return out
}

/** What an event is about: the agent, session and automation it names, or that its resource is. */
export interface WebhookEventSubjects {
	readonly agent_id: string | undefined
	readonly session_id: string | undefined
	readonly automation_id: string | undefined
}

export const encodeWebhookFilters = (filters: WebhookFilters): string => {
	const kept = {
		...((filters.agent_ids?.length ?? 0) === 0 ? {} : { agent_ids: filters.agent_ids }),
		...((filters.session_ids?.length ?? 0) === 0 ? {} : { session_ids: filters.session_ids }),
		...((filters.automation_ids?.length ?? 0) === 0
			? {}
			: { automation_ids: filters.automation_ids }),
	}
	return Object.keys(kept).length === 0 ? "" : JSON.stringify(kept)
}

const decodeStoredFilters = Schema.decodeUnknownOption(Schema.fromJsonString(WebhookFilters))

/** The filters a stored endpoint or subscription entry holds; none for an empty or unreadable value. */
export const decodeWebhookFilters = (encoded: string): WebhookFilters =>
	encoded.length === 0 ? {} : Option.getOrElse(decodeStoredFilters(encoded), () => ({}))

const matchesIds = (ids: ReadonlyArray<string> | undefined, subject: string | undefined) =>
	ids === undefined || ids.length === 0 || (subject !== undefined && ids.includes(subject))

const decodeFilterObject = Schema.decodeUnknownOption(
	Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
)
const knownFilters = Schema.decodeUnknownOption(WebhookFilters)

export const decodeDeliveryFilters = (
	encoded: string,
): Result.Result<WebhookFilters, "malformed" | "unsupported"> => {
	if (encoded === "") {
		return Result.succeed({})
	}
	const parsed = decodeFilterObject(encoded)
	if (Option.isNone(parsed)) {
		return Result.fail("malformed")
	}
	const known = knownFilters(parsed.value)
	if (Option.isNone(known)) {
		return Result.fail("malformed")
	}
	if (Object.keys(parsed.value).some((key) => !Object.hasOwn(WebhookFilters.fields, key))) {
		return Result.fail("unsupported")
	}
	return Result.succeed(known.value)
}

export const matchesWebhookFilters = (
	filters: WebhookFilters,
	subjects: WebhookEventSubjects,
): boolean => {
	return (
		matchesIds(filters.agent_ids, subjects.agent_id) &&
		matchesIds(filters.session_ids, subjects.session_id) &&
		matchesIds(filters.automation_ids, subjects.automation_id)
	)
}

export const matchesWebhookSubscription = (
	eventTypes: string | ReadonlyArray<string>,
	eventType: string,
): boolean => {
	const list = typeof eventTypes === "string" ? decodeWebhookEventTypes(eventTypes) : eventTypes
	return list.includes("*") || list.includes(eventType)
}
