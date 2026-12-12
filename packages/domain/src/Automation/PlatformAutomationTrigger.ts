import {
	AutomationPlatformTriggers,
	AutomationTriggerDedupe,
	MAX_AUTOMATION_CHILD_DEPTH,
} from "@checkfu/sdk/Schemas"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { AutomationId } from "./Automation.id.ts"

export const MAX_PLATFORM_TRIGGER_DEPTH = 3
// Each platform hop can come from the end of a full child workflow chain.
const MAX_PLATFORM_TRIGGER_ANCESTORS = MAX_PLATFORM_TRIGGER_DEPTH * (MAX_AUTOMATION_CHILD_DEPTH + 1)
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
	ancestors: Schema.Array(AutomationId).check(Schema.isMaxLength(MAX_PLATFORM_TRIGGER_ANCESTORS)),
})
export type PlatformAutomationOrigin = typeof PlatformAutomationOrigin.Type

export const nextPlatformAutomationOrigin = (
	target: AutomationId,
	source: AutomationId | undefined,
	origin: PlatformAutomationOrigin | undefined,
	parents: ReadonlyArray<AutomationId> = [],
): PlatformAutomationOrigin | null => {
	const depth = (origin?.depth ?? 0) + 1
	const ancestors = [
		...new Set([
			...(origin?.ancestors ?? []),
			...parents,
			...(source === undefined ? [] : [source]),
		]),
	]
	if (
		depth > MAX_PLATFORM_TRIGGER_DEPTH ||
		ancestors.length > MAX_PLATFORM_TRIGGER_ANCESTORS ||
		ancestors.includes(target)
	) {
		return null
	}
	return { depth, ancestors }
}
