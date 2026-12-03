import { Field, Input, Select } from "@checkfu/ui/controls"
import { sx } from "@checkfu/ui/sx"
import { Html } from "@effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Schema } from "effect"
import { readSchedulePreset, scheduleFrequencies } from "../automation-labels.ts"
import { Message } from "./automation-form-messages.ts"

const styles = stylex.create({ contents: { display: "contents" } })

const changePreset = (day: string, time: string) => {
	const [hour, minute] = time.split(":")
	return hour === undefined || minute === undefined
		? undefined
		: Message.ChangeText({
				field: "expression",
				value: `${Number(minute)} ${Number(hour)} * * ${day}`,
			})
}

export const AutomationSchedulePreset = Html.component({
	name: "AutomationSchedulePreset",
	props: Schema.String,
	model: Schema.Null,
	message: Message,
	events: Message,
	restore: false,
}).make({
	init: () => null,
	update: ($, message) => $.emit(message),
	view: (h) => {
		const preset = readSchedulePreset(h.props)
		const time = preset?.time ?? "09:00"
		return h.div.attrs(sx(styles.contents)).children(
			Field(h, { id: "automation-frequency", label: "Repeat" }, (attrs) => [
				Select(h)
					.attrs(attrs)
					.value(preset?.frequency ?? "")
					.on("change", ({ value }) => changePreset(value, time))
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
							.on("change", ({ value }) => changePreset(preset.frequency, value)),
					]),
		)
	},
})
