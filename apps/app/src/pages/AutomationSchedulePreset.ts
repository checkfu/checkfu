import { Field, Input, Select } from "@checkfu/ui/controls"
import type { Html } from "@effect/ui/html"
import { readSchedulePreset, scheduleFrequencies } from "../automation-labels.ts"

export function AutomationSchedulePreset<M>(
	h: Html.H<M>,
	expression: string,
	change: (expression: string) => M,
) {
	const preset = readSchedulePreset(expression)
	const time = preset?.time ?? "09:00"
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
				.value(preset?.frequency ?? "")
				.on("change", ({ value }) => update(value, time))
				.children(
					preset === undefined
						? h.option.attrs({ value: "", disabled: "" }).children("Custom cron")
						: null,
					scheduleFrequencies.map(([value, label]) =>
						h.option.key(value).attr("value", value).children(label),
					),
				),
		]),
		preset === undefined
			? null
			: Field(h, { id: "automation-local-time", label: "Local time" }, (attrs) => [
					Input(h)
						.attrs({ ...attrs, type: "time" })
						.value(time)
						.on("change", ({ value }) => update(preset.frequency, value)),
				]),
	]
}
