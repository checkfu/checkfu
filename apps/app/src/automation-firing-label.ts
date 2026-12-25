import type { Automation } from "./effect-ui/AutomationData.ts"

export const localTimezone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone

/** The zone an automation's times are shown in. */
export const automationZone = (schedule: Automation["schedule"] | undefined): string =>
	schedule === null || schedule === undefined
		? localTimezone()
		: schedule.type === "cron"
			? schedule.timezone
			: "UTC"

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
