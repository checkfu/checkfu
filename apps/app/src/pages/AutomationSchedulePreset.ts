import { Button, Field, Input, Select } from "@checkfu/ui/controls"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Schema } from "effect"
import { localTimezone } from "../automation-firing-label.ts"
import {
	intervalFrequencies,
	readSchedulePreset,
	scheduleFrequencies,
} from "../automation-schedule-preset.ts"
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
					description:
						"Search by city or enter an IANA time zone. Choose UTC if clock changes must not affect the interval.",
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

const readSingleClockValue = (field: string, max: number): number | undefined => {
	let value: number | undefined
	for (const part of field.split(",")) {
		const match = /^(\d+)(?:-(\d+))?(?:\/(\d+))?$/u.exec(part)
		if (match === null) {
			return undefined
		}
		const start = Number(match[1])
		const step = Number(match[3] ?? 1)
		const end = Number(match[2] ?? (match[3] === undefined ? start : max))
		if (
			end < start ||
			end > max ||
			step < 1 ||
			step > max ||
			end - start >= step ||
			(value !== undefined && value !== start)
		) {
			return undefined
		}
		value = start
	}
	return value
}

const readFixedTime = (expression: string): string | undefined => {
	// Repeat replaces the calendar fields. Keep the time when both clock fields select one value.
	const fields = expression.trim().split(/\s+/u)
	const [minuteField, hourField] = fields
	if (fields.length !== 5 || minuteField === undefined || hourField === undefined) {
		return undefined
	}
	const minute = readSingleClockValue(minuteField, 59)
	const hour = readSingleClockValue(hourField, 23)
	return minute === undefined || hour === undefined ? undefined : `${hour}:${minute}`
}

export const AutomationSchedulePreset = Html.component({
	name: "AutomationSchedulePreset",
	props: Schema.Struct({ expression: Schema.String, frequent: Schema.Boolean }),
	model: Schema.Null,
	message: Message,
	events: Message,
	restore: false,
}).make({
	init: () => null,
	update: ($, message) => $.emit(message),
	view: (h) => {
		const { expression, frequent } = h.props
		const found = readSchedulePreset(expression)
		const preset = !frequent && found?.time === null ? undefined : found
		return h.div.attrs(sx(styles.contents)).children(
			Field(h, { id: "automation-frequency", label: "Repeat" }, (attrs) => [
				Select(h)
					.attrs(attrs)
					.value(preset?.frequency ?? "")
					.on("change", ({ value }) =>
						intervalFrequencies.some(([interval]) => interval === value)
							? Message.ChangeText({ field: "expression", value })
							: changePreset(value, preset?.time ?? readFixedTime(expression) ?? "09:00"),
					)
					.children(
						preset === undefined
							? h.option.attrs({ value: "", disabled: "" }).children("Custom cron")
							: null,
						(frequent ? [...intervalFrequencies, ...scheduleFrequencies] : scheduleFrequencies).map(
							([value, label]) => h.option.key(value).attr("value", value).children(label),
						),
					),
			]),
			preset === undefined || preset.time === null
				? null
				: Field(h, { id: "automation-local-time", label: "Local time" }, (attrs) => [
						Input(h)
							.attrs({ ...attrs, type: "time" })
							.value(preset.time)
							.on("change", ({ value }) => changePreset(preset.frequency, value)),
					]),
		)
	},
})
