import { Field, Input, Select } from "@checkfu/ui/controls"
import type { Html } from "@effect/ui/html"

const frequencies = [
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

export function AutomationSchedulePreset<M>(
	h: Html.H<M>,
	expression: string,
	change: (expression: string) => M,
) {
	const [minute = "", hour = "", day, month, weekday, ...rest] = expression.trim().split(/\s+/u)
	const frequency =
		/^[0-5]?\d$/u.test(minute) &&
		/^(?:[01]?\d|2[0-3])$/u.test(hour) &&
		day === "*" &&
		month === "*" &&
		rest.length === 0 &&
		frequencies.some(([value]) => value === weekday)
			? weekday
			: undefined
	const time =
		frequency === undefined ? "09:00" : hour.padStart(2, "0") + ":" + minute.padStart(2, "0")
	const update = (day: string, time: string) => {
		const [hour, minute] = time.split(":")
		return hour === undefined || minute === undefined
			? undefined
			: change(`${Number(minute)} ${Number(hour)} * * ${day}`)
	}
	return [
		Field(h, { id: "automation-frequency", label: "Repeat" }, (attrs) => [
			Select(h)
				.attrs(attrs)
				.value(frequency ?? "")
				.on("change", ({ value }) => update(value, time))
				.children(
					frequency === undefined
						? h.option.attrs({ value: "", disabled: "" }).children("Custom cron")
						: null,
					frequencies.map(([value, label]) =>
						h.option.key(value).attr("value", value).children(label),
					),
				),
		]),
		frequency === undefined
			? null
			: Field(h, { id: "automation-local-time", label: "Local time" }, (attrs) => [
					Input(h)
						.attrs({ ...attrs, type: "time" })
						.value(time)
						.on("change", ({ value }) => update(frequency, value)),
				]),
	]
}
