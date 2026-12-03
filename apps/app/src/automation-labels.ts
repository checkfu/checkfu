import type { JsonAutomation } from "@checkfu/sdk/client"

export const messageOf = (automation: Pick<JsonAutomation, "initial_events">): string =>
	automation.initial_events
		.flatMap((event) => event.content)
		.map((block) => block.text)
		.join("\n")

export const cronExpressionDescription =
	"Use five fields for one minute, such as 0 9 * * 1-5. To set seconds, add one value at the start, such as 30 0 9 * * 1-5."

export const scheduleFrequencies = [
	["*", "Every day"],
	["1-5", "Weekdays"],
	["1", "Every Monday"],
	["2", "Every Tuesday"],
	["3", "Every Wednesday"],
	["4", "Every Thursday"],
	["5", "Every Friday"],
	["6", "Every Saturday"],
	["0", "Every Sunday"],
] as const

export const readSchedulePreset = (expression: string) => {
	const match = /^([0-5]?\d)\s+([01]?\d|2[0-3])\s+\*\s+\*\s+(\S+)$/u.exec(expression.trim())
	if (match === null) {
		return undefined
	}
	const [, minute = "", hour = "", weekday] = match
	const choice = scheduleFrequencies.find(([value]) => value === weekday)
	if (choice === undefined) {
		return undefined
	}
	const [frequency, label] = choice
	return { frequency, label, time: `${hour.padStart(2, "0")}:${minute.padStart(2, "0")}` }
}

const firingFormat = (timeZone: string, withYear: boolean, withSeconds: boolean) =>
	new Intl.DateTimeFormat(undefined, {
		weekday: "short",
		...(withYear ? { year: "numeric" } : {}),
		month: "short",
		day: "numeric",
		hour: "numeric",
		minute: "2-digit",
		...(withSeconds ? { second: "2-digit" } : {}),
		timeZone,
		timeZoneName: "short",
	})

const yearFormat = (timeZone: string) =>
	new Intl.DateTimeFormat("en", { calendar: "gregory", year: "numeric", timeZone })

const firingYear = (timeZone: string) => {
	try {
		return yearFormat(timeZone)
	} catch (error) {
		if (error instanceof RangeError) {
			return yearFormat("UTC")
		}
		throw error
	}
}

export const makeFiringLabel = (now = Date.now()) => {
	const zones = new Map<
		string,
		{
			readonly year: Intl.DateTimeFormat
			readonly currentYear: string
			readonly formats: Map<number, Intl.DateTimeFormat>
		}
	>()
	return (iso: string, timezone: string): string => {
		let zone = zones.get(timezone)
		if (zone === undefined) {
			const year = firingYear(timezone)
			zone = { year, currentYear: year.format(now), formats: new Map() }
			zones.set(timezone, zone)
		}
		const at = new Date(iso)
		const withYear = zone.year.format(at) !== zone.currentYear
		const withSeconds = at.getUTCSeconds() !== 0
		const key = Number(withYear) * 2 + Number(withSeconds)
		let format = zone.formats.get(key)
		if (format === undefined) {
			format = firingFormat(zone.year.resolvedOptions().timeZone, withYear, withSeconds)
			zone.formats.set(key, format)
		}
		return format.format(at)
	}
}

export const firingLabel = (iso: string, timezone: string, now?: number): string =>
	makeFiringLabel(now)(iso, timezone)
