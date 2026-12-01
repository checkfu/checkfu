import { AutomationPlatformTriggers, AutomationTriggerDedupe } from "@checkfu/sdk/Schemas"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { AutomationId } from "./Automation.id.ts"

export const MAX_PLATFORM_TRIGGER_DEPTH = 3
export const PlatformAutomationConfigText = Schema.String.check(Schema.isMaxLength(12_288))

const configJson = Schema.fromJsonString(AutomationPlatformTriggers)
const decodeConfig = Schema.decodeOption(configJson)
const encodeConfig = Schema.encodeSync(configJson)

export const decodePlatformAutomationConfig = (value: string | undefined) =>
	value === undefined ? [] : Option.getOrElse(decodeConfig(value), () => [])

export const encodePlatformAutomationConfig = (triggers: typeof AutomationPlatformTriggers.Type) =>
	triggers.length === 0 ? undefined : encodeConfig(triggers)

const isDedupeReference = Schema.is(AutomationTriggerDedupe)
const isList = (value: Schema.Json): value is ReadonlyArray<Schema.Json> => Array.isArray(value)

export const triggerDedupeKey = (
	reference: string | undefined,
	body: Schema.Json,
): string | undefined => {
	if (!isDedupeReference(reference)) {
		return undefined
	}
	let value = body
	for (const segment of reference.slice(2, -2).trim().split(".").slice(2)) {
		if (
			value === null ||
			typeof value !== "object" ||
			isList(value) ||
			!Object.hasOwn(value, segment)
		) {
			return undefined
		}
		value = value[segment] ?? null
	}
	if (typeof value === "number" || typeof value === "boolean") {
		return JSON.stringify(value)
	}
	return typeof value === "string" && value.length > 0 && value.length <= 256
		? JSON.stringify(value)
		: undefined
}

export const PlatformAutomationOrigin = Schema.Struct({
	depth: Schema.Int.check(
		Schema.isGreaterThanOrEqualTo(1),
		Schema.isLessThanOrEqualTo(MAX_PLATFORM_TRIGGER_DEPTH),
	),
	ancestors: Schema.Array(AutomationId).check(Schema.isMaxLength(MAX_PLATFORM_TRIGGER_DEPTH)),
})
export type PlatformAutomationOrigin = typeof PlatformAutomationOrigin.Type

export const nextPlatformAutomationOrigin = (
	target: AutomationId,
	source: AutomationId | undefined,
	origin: PlatformAutomationOrigin | undefined,
): PlatformAutomationOrigin | null => {
	const depth = (origin?.depth ?? 0) + 1
	const ancestors =
		source === undefined ? (origin?.ancestors ?? []) : [...(origin?.ancestors ?? []), source]
	if (
		depth > MAX_PLATFORM_TRIGGER_DEPTH ||
		ancestors.length > MAX_PLATFORM_TRIGGER_DEPTH ||
		ancestors.includes(target)
	) {
		return null
	}
	return { depth, ancestors }
}
