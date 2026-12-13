type DurationUnit =
	| "nano"
	| "nanos"
	| "micro"
	| "micros"
	| "milli"
	| "millis"
	| "second"
	| "seconds"
	| "minute"
	| "minutes"
	| "hour"
	| "hours"
	| "day"
	| "days"
	| "week"
	| "weeks"

export interface DurationObject {
	readonly weeks?: number | undefined
	readonly days?: number | undefined
	readonly hours?: number | undefined
	readonly minutes?: number | undefined
	readonly seconds?: number | undefined
	readonly milliseconds?: number | undefined
	readonly microseconds?: number | undefined
	readonly nanoseconds?: number | undefined
}

const DURATION_KEY = "~effect/Duration"

/** A duration made by the `effect` library's `Duration` module. */
export interface EffectDuration {
	readonly [DURATION_KEY]: typeof DURATION_KEY
}

/**
 * A length of time: milliseconds as a number, nanoseconds as a bigint, a `[seconds, nanos]` pair,
 * text such as `"30 seconds"`, an object such as `{ minutes: 2 }`, or an `effect` `Duration`.
 */
export type DurationInput =
	| number
	| bigint
	| readonly [seconds: number, nanos: number]
	| `${number} ${DurationUnit}`
	| "Infinity"
	| "-Infinity"
	| DurationObject
	| EffectDuration

const UNIT_MILLIS = {
	nano: 1e-6,
	micro: 1e-3,
	milli: 1,
	second: 1000,
	minute: 60_000,
	hour: 3_600_000,
	day: 86_400_000,
	week: 604_800_000,
} as const

const isUnit = (unit: string): unit is keyof typeof UNIT_MILLIS => Object.hasOwn(UNIT_MILLIS, unit)

const DURATION_TEXT = /^(-?\d+(?:\.\d+)?)\s+(nano|micro|milli|second|minute|hour|day|week)s?$/u

// An effect Duration keeps its length in `value`, tagged Millis, Nanos, Infinity or NegativeInfinity.
const fromEffectDuration = (input: EffectDuration): number | undefined => {
	const value = "value" in input ? input.value : undefined
	if (typeof value !== "object" || value === null || !("_tag" in value)) {
		return undefined
	}
	switch (value._tag) {
		case "Millis": {
			const millis = "millis" in value ? value.millis : undefined
			return typeof millis === "number" ? millis : undefined
		}
		case "Nanos": {
			const nanos = "nanos" in value ? value.nanos : undefined
			return typeof nanos === "bigint" ? Number(nanos) / 1e6 : undefined
		}
		case "Infinity":
			return Infinity
		case "NegativeInfinity":
			return -Infinity
		default:
			return undefined
	}
}

// A missing or NaN part adds nothing.
const amount = (part: number | undefined): number =>
	part === undefined || Number.isNaN(part) ? 0 : part

const fromObject = (input: DurationObject): number =>
	amount(input.weeks) * UNIT_MILLIS.week +
	amount(input.days) * UNIT_MILLIS.day +
	amount(input.hours) * UNIT_MILLIS.hour +
	amount(input.minutes) * UNIT_MILLIS.minute +
	amount(input.seconds) * UNIT_MILLIS.second +
	amount(input.milliseconds) +
	amount(input.microseconds) / 1000 +
	amount(input.nanoseconds) / 1e6

const isPair = (input: DurationInput): input is readonly [seconds: number, nanos: number] =>
	Array.isArray(input) && input.length === 2

/** The duration in milliseconds, or undefined when the input is not a duration. */
const readMillis = (input: DurationInput): number | undefined => {
	switch (typeof input) {
		case "number":
			return Number.isNaN(input) ? 0 : input
		case "bigint":
			return Number(input) / 1e6
		case "string": {
			if (input === "Infinity") {
				return Infinity
			}
			if (input === "-Infinity") {
				return -Infinity
			}
			const match = DURATION_TEXT.exec(input)
			const count = match?.[1]
			const unit = match?.[2]
			return count === undefined || unit === undefined || !isUnit(unit)
				? undefined
				: Number(count) * UNIT_MILLIS[unit]
		}
		case "object": {
			if (input === null) {
				return undefined
			}
			if (DURATION_KEY in input) {
				return fromEffectDuration(input)
			}
			if (isPair(input)) {
				const [seconds, nanos] = input
				if (typeof seconds !== "number" || typeof nanos !== "number") {
					return undefined
				}
				if (Number.isNaN(seconds) || Number.isNaN(nanos)) {
					return 0
				}
				if (seconds === -Infinity || nanos === -Infinity) {
					return -Infinity
				}
				return seconds * 1000 + nanos / 1e6
			}
			return Array.isArray(input) ? undefined : fromObject(input)
		}
		default:
			return undefined
	}
}

/** A duration in milliseconds written as days, hours, minutes, seconds, milliseconds and nanoseconds, such as `1s 500ms`. */
export const formatMillis = (millis: number): string => {
	if (millis === Infinity || millis === -Infinity) {
		return String(millis)
	}
	if (millis === 0) {
		return "0"
	}
	if (millis < 0) {
		return `-${formatMillis(-millis)}`
	}
	const nanos = BigInt(Math.round(millis * 1e6))
	const ms = nanos / 1_000_000n
	const sec = ms / 1000n
	const min = sec / 60n
	const hr = min / 60n
	const pieces = [
		[hr / 24n, "d"],
		[hr % 24n, "h"],
		[min % 60n, "m"],
		[sec % 60n, "s"],
		[ms % 1000n, "ms"],
		[nanos % 1_000_000n, "ns"],
	] as const
	return pieces.flatMap(([count, unit]) => (count === 0n ? [] : [`${count}${unit}`])).join(" ")
}

/** Milliseconds in a duration, or undefined when it is not one (including when reading it throws). */
export const durationMillis = (input: DurationInput): number | undefined => {
	try {
		return readMillis(input)
	} catch {
		return undefined
	}
}
