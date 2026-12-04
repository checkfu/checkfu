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

export { firingLabel, makeFiringLabel } from "./automation-firing-label.ts"
