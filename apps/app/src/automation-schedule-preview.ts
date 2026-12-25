import * as Schema from "effect/Schema"
import { makeFiringLabel } from "./automation-firing-label.ts"
import { dashboardFetch } from "./dashboard-fetch.ts"

const decodeTimes = Schema.decodeUnknownSync(Schema.Array(Schema.String))

export const loadSchedulePreview = async (
	schedule: { readonly expression: string; readonly timezone: string },
	signal: AbortSignal,
) => {
	const query = new URLSearchParams(schedule)
	const response = await dashboardFetch(`/dashboard/automation-schedule?${query}`, { signal })
	if (!response.ok) {
		throw new Error("Could not preview the schedule.")
	}
	const times = decodeTimes(await response.json())
	if (times.length === 0) {
		return []
	}
	const format = makeFiringLabel()
	return times.map((at) => ({ at, label: format(at, schedule.timezone) }))
}
