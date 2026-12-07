import * as Boolean from "effect/Boolean"
import * as Cron from "effect/Cron"
import * as DateTime from "effect/DateTime"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { AutomationSchedule } from "./AutomationTypes.ts"
import { decodeGraph } from "./Graph.ts"

const OptionalSchedule = Schema.NullOr(AutomationSchedule)

export const scheduleFromPublic = Schema.decodeSync(OptionalSchedule)
export const publicSchedule = Schema.encodeSync(OptionalSchedule)

export const UPCOMING_FIRINGS = 5

const LOOKBACK_MILLIS = 3 * 60 * 60 * 1000

const firings = Option.liftThrowable(
	(
		cron: Cron.Cron,
		zone: DateTime.TimeZone,
		after: number,
		count: number,
	): ReadonlyArray<number> => {
		const found: Array<number> = []
		if (!Number.isSafeInteger(count) || count < 1) {
			return found
		}
		const wallClockAfter =
			after + DateTime.zonedOffset(DateTime.makeZonedUnsafe(after, { timeZone: zone }))
		for (const wallClock of Cron.sequence(cron, wallClockAfter - LOOKBACK_MILLIS)) {
			const at = DateTime.toEpochMillis(
				DateTime.makeZonedUnsafe(wallClock, { timeZone: zone, adjustForTimeZone: true }),
			)
			if (at > Math.max(after, found.at(-1) ?? after)) {
				found.push(at)
			}
			if (found.length === count) {
				return found
			}
		}
		return found
	},
)

const utc = (): DateTime.TimeZone.Named => DateTime.zoneMakeNamedUnsafe("UTC")

const hasADate = (expression: string): boolean =>
	Option.getSuccess(Cron.parse(expression, utc())).pipe(
		Option.flatMap((cron) => firings(cron, utc(), 0, 1)),
		Option.isSome,
	)

const offsets = new WeakMap<DateTime.TimeZone.Named, boolean>()

const isOffset = (zone: DateTime.TimeZone.Named): boolean => {
	const known = offsets.get(zone)
	if (known !== undefined) {
		return known
	}
	const offset = Option.exists(
		DateTime.zoneFromString(
			new Intl.DateTimeFormat("en-US", { timeZone: zone.id }).resolvedOptions().timeZone,
		),
		DateTime.isTimeZoneOffset,
	)
	offsets.set(zone, offset)
	return offset
}

const parseInZone = (
	expression: string,
	timezone: string,
): Option.Option<readonly [Cron.Cron, DateTime.TimeZone.Named]> =>
	DateTime.zoneMakeNamed(timezone).pipe(
		Option.filter((zone) => !isOffset(zone)),
		Option.flatMap((zone) =>
			Option.getSuccess(Cron.parse(expression, utc())).pipe(
				Option.map((cron) => [cron, zone] as const),
			),
		),
		Option.filter(([cron]) => cron.seconds.size === 1),
		Option.filter(() => hasADate(expression)),
	)

export const automationScheduleFields = (schedule: AutomationSchedule | null) => ({
	schedule_expression: schedule?.type === "cron" ? schedule.expression : "",
	schedule_timezone: schedule?.type === "cron" ? schedule.timezone : "",
	schedule_once_at: schedule?.type === "once" ? schedule.at : 0,
})

export const changesSchedule = (
	schedule: AutomationSchedule | null,
	current: {
		readonly schedule_expression: string
		readonly schedule_timezone: string
		readonly schedule_once_at: number
	},
): boolean =>
	differsFromScheduleFields(
		schedule,
		current.schedule_expression,
		current.schedule_timezone,
		current.schedule_once_at,
	)

export const differsFromScheduleFields = (
	schedule: AutomationSchedule | null,
	expression: string,
	timezone: string,
	onceAt: number,
): boolean => {
	const fields = automationScheduleFields(schedule)
	return Boolean.some([
		fields.schedule_expression !== expression,
		fields.schedule_timezone !== timezone,
		fields.schedule_once_at !== onceAt,
	])
}

const workflowCanFireEveryMinute = (text: string | undefined): boolean =>
	Option.exists(decodeGraph(text), (graph) => {
		const first = graph.nodes[graph.start]
		return first !== undefined && first.type !== "agent"
	})

export const isUsableSchedule = (expression: string, timezone: string, graph?: string): boolean =>
	Option.exists(
		parseInZone(expression, timezone),
		([cron]) => cron.minutes.size === 1 || workflowCanFireEveryMinute(graph),
	)

export const isUsableAutomationSchedule = (
	schedule: AutomationSchedule | null,
	graph?: string,
): boolean =>
	schedule === null ||
	(schedule.type === "once"
		? schedule.at > 0
		: isUsableSchedule(schedule.expression, schedule.timezone, graph))

export const upcomingOccurrences = (
	expression: string,
	timezone: string,
	after: number,
	count: number,
): ReadonlyArray<number> =>
	parseInZone(expression, timezone).pipe(
		Option.flatMap(([cron, zone]) => firings(cron, zone, after, count)),
		Option.getOrElse((): ReadonlyArray<number> => []),
	)

export const firingsAhead = (upcoming: ReadonlyArray<number>, now: number): ReadonlyArray<number> =>
	upcoming.filter((at, index) => index === 0 || at > Math.max(upcoming[0] ?? at, now))

export const nextOccurrence = (
	expression: string,
	timezone: string,
	after: number,
): number | null => upcomingOccurrences(expression, timezone, after, 1)[0] ?? null
