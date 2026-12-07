import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import { Html } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Schema } from "effect"
import { firingLabel } from "../automation-firing-label.ts"
import { readSchedulePreset } from "../automation-schedule-preset.ts"
import { Schedule } from "../effect-ui/AutomationData.ts"

const styles = stylex.create({
	stack: { display: "flex", flexDirection: "column", gap: space.md },
})

export const AutomationScheduleSummary = Html.component({
	name: "AutomationScheduleSummary",
	props: Schema.Struct({ schedule: Schedule, zone: Schema.String, events: Schema.String }),
	model: Schema.Void,
	message: Schema.Never,
	restore: false,
}).make({
	init: () => undefined,
	update: ($) => $.model,
	view: (h) => {
		const { schedule, zone, events } = h.props
		const preset = schedule.type === "cron" ? readSchedulePreset(schedule.expression) : undefined
		return h.div
			.attrs(sx(styles.stack))
			.children(
				preset === undefined ? null : h.span.children(`${preset.label} at ${preset.time}`),
				schedule.type === "cron"
					? h.code.attrs(sx(ui.code)).children(schedule.expression)
					: h.time.attr("datetime", schedule.at).children(firingLabel(schedule.at, zone)),
				h.span.attrs(sx(ui.hint)).children(zone),
				events === "" ? null : events,
			)
	},
})

export const AutomationUpcomingRuns = Html.component({
	name: "AutomationUpcomingRuns",
	props: Schema.Struct({ times: Schema.Array(Schema.String), zone: Schema.String }),
	model: Schema.Void,
	message: Schema.Never,
	restore: false,
}).make({
	init: () => undefined,
	update: ($) => $.model,
	view: (h) =>
		h.div
			.attrs({ "aria-label": "Upcoming runs", ...sx(styles.stack) })
			.children(
				h.h3.attrs(sx(ui.label)).children("Next runs"),
				h.ul.children(
					h.props.times.map((at) =>
						h.li
							.key(at)
							.children(h.time.attr("datetime", at).children(firingLabel(at, h.props.zone))),
					),
				),
			),
})
