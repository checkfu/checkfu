import type { JsonAutomation } from "@checkfu/sdk/client"

export const messageOf = (automation: Pick<JsonAutomation, "initial_events">): string =>
	automation.initial_events
		.flatMap((event) => event.content)
		.map((block) => block.text)
		.join("\n")

export const cronExpressionDescription =
	"Use five fields for one minute, such as 0 9 * * 1-5. To set seconds, add one value at the start, such as 30 0 9 * * 1-5."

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

export const firingLabel = (iso: string, timezone: string, now = Date.now()): string => {
	const at = new Date(iso)
	const year = firingYear(timezone)
	const withYear = year.format(at) !== year.format(now)
	return firingFormat(year.resolvedOptions().timeZone, withYear, at.getUTCSeconds() !== 0).format(
		at,
	)
}
