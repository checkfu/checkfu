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

export const intervalFrequencies = [
	["* * * * *", "Every minute"],
	["*/5 * * * *", "Every 5 minutes"],
	["*/15 * * * *", "Every 15 minutes"],
	["*/30 * * * *", "Every 30 minutes"],
] as const

export const readSchedulePreset = (expression: string) => {
	const normalized = expression.trim().replaceAll(/\s+/gu, " ")
	const interval = intervalFrequencies.find(([value]) => value === normalized)
	if (interval !== undefined) {
		const [frequency, label] = interval
		return { frequency, label, time: null }
	}
	const match = /^([0-5]?\d)\s+([01]?\d|2[0-3])\s+\*\s+\*\s+(\S+)$/u.exec(normalized)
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

export const schedulePresetLabel = (expression: string): string | undefined => {
	const preset = readSchedulePreset(expression)
	if (preset === undefined) {
		return undefined
	}
	return preset.time === null ? preset.label : `${preset.label} at ${preset.time}`
}
