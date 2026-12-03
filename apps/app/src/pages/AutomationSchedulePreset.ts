import { Button, Field, Input, Select } from "@checkfu/ui/controls"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Schema } from "effect"
import { localTimezone } from "../automation-form-draft.ts"
import { readSchedulePreset, scheduleFrequencies } from "../automation-labels.ts"
import { Message } from "./automation-form-messages.ts"

const styles = stylex.create({
	contents: { display: "contents" },
	zoneOptions: { display: "flex", flexWrap: "wrap", gap: space.xs },
})
const timezones = Array.from(
	new Set([localTimezone(), "UTC", ...(Intl.supportedValuesOf?.("timeZone") ?? [])]),
)
const normalizeZone = (zone: string) => zone.trim().toLowerCase().replaceAll("_", " ")
const zoneOptions = (value: string) => {
	const query = normalizeZone(value)
	if (query === "") {
		return timezones.slice(0, 2)
	}
	if (query.length < 2 || timezones.includes(value.trim())) {
		return []
	}
	return timezones.filter((zone) => normalizeZone(zone).includes(query)).slice(0, 4)
}
const ZoneMessage = UiSchema.TaggedEnum({
	Typed: { value: Schema.String },
	Picked: { value: Schema.String },
})
class FocusTimezone extends Command.Service<FocusTimezone>()("dashboard/FocusAutomationTimezone", {
	args: {},
}) {
	static readonly layer = this.toLayer(() =>
		Effect.sync(() => document.getElementById("automation-timezone")?.focus()),
	)
}

export const ScheduleTimezone = Html.component({
	name: "ScheduleTimezone",
	props: Schema.String,
	model: Schema.Null,
	message: ZoneMessage,
	events: Message,
	restore: false,
})
	.make({
		init: () => null,
		update: {
			Typed: ($, { value }) => $.emit(Message.ChangeText({ field: "timezone", value })),
			Picked: ($, { value }) =>
				$.emit(Message.ChangeText({ field: "timezone", value })).run(FocusTimezone.make({})),
		},
		view: (h) => {
			const zones = zoneOptions(h.props)
			return Field(
				h,
				{
					id: "automation-timezone",
					label: "Timezone",
					description: "Search by city or enter an IANA time zone.",
				},
				(attrs) => [
					Input(h)
						.attrs({ ...attrs, required: "", autocomplete: "off" })
						.value(h.props)
						.on("input", ({ value }) => ZoneMessage.Typed({ value })),
					zones.length === 0
						? null
						: h.div
								.attrs({
									role: "group",
									"aria-label": "Matching time zones",
									...sx(styles.zoneOptions),
								})
								.children(
									zones.map((value) =>
										Button(h, { size: "sm", variant: "outline" })
											.key(value)
											.on("click", ZoneMessage.Picked({ value }))
											.children(value),
									),
								),
				],
			)
		},
	})
	.pipe(Component.provide(FocusTimezone.layer))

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
