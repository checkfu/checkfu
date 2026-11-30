import type { JsonAutomation } from "@checkfu/sdk/client"

export const messageOf = (automation: JsonAutomation): string =>
	automation.initial_events
		.flatMap((event) => event.content)
		.map((block) => block.text)
		.join("\n")

const firingFormat = (timeZone: string, withYear: boolean) =>
	new Intl.DateTimeFormat(undefined, {
		weekday: "short",
		...(withYear ? { year: "numeric" } : {}),
		month: "short",
		day: "numeric",
		hour: "numeric",
		minute: "2-digit",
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

export const firingLabel = (iso: string, timezone: string, now = Date.now()): string => {
	const at = new Date(iso)
	const year = firingYear(timezone)
	const withYear = year.format(at) !== year.format(now)
	return firingFormat(year.resolvedOptions().timeZone, withYear).format(at)
}
