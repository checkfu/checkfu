import * as Boolean from "effect/Boolean"
import * as Cron from "effect/Cron"
import * as DateTime from "effect/DateTime"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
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

// Why a cron schedule cannot be used, or the parsed schedule.
type CronReading =
	| { readonly _tag: "Usable"; readonly cron: Cron.Cron; readonly zone: DateTime.TimeZone.Named }
	| { readonly _tag: "Unusable"; readonly problem: string }

const IANA_EXAMPLE = "an IANA time zone name such as America/New_York"
const CRON_FIELDS = "minute hour day month weekday"

const readCron = (expression: string, timezone: string): CronReading => {
	const zone = Option.filter(DateTime.zoneMakeNamed(timezone), (named) => !isOffset(named))
	if (Option.isNone(zone)) {
		return { _tag: "Unusable", problem: `${timezone} is not ${IANA_EXAMPLE}.` }
	}
	const fields = expression
		.trim()
		.split(/\s+/u)
		.filter((field) => field !== "").length
	if (fields !== 5 && fields !== 6) {
		return {
			_tag: "Unusable",
			problem: `A cron expression has 5 fields (${CRON_FIELDS}); "${expression}" has ${fields}.`,
		}
	}
	const parsed = Cron.parse(expression, utc())
	if (Result.isFailure(parsed)) {
		const part = parsed.failure.input
		const at = part === undefined || part === expression ? "" : ` at "${part}"`
		const reason = parsed.failure.message
		return {
			_tag: "Unusable",
			problem: `The cron expression "${expression}" is unusable${at}: ${reason.charAt(0).toLowerCase()}${reason.slice(1)}.`,
		}
	}
	const cron = parsed.success
	if (cron.seconds.size !== 1) {
		return {
			_tag: "Unusable",
			problem: `The cron expression "${expression}" fires more than once a minute. Leave out the seconds field.`,
		}
	}
	if (!hasADate(expression)) {
		return {
			_tag: "Unusable",
			problem: `The cron expression "${expression}" never fires: no date matches it.`,
		}
	}
	return { _tag: "Usable", cron, zone: zone.value }
}

const parseInZone = (
	expression: string,
	timezone: string,
): Option.Option<readonly [Cron.Cron, DateTime.TimeZone.Named]> => {
	const reading = readCron(expression, timezone)
	return reading._tag === "Usable" ? Option.some([reading.cron, reading.zone]) : Option.none()
}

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

const AGENT_HOURLY =
	"An Automation that starts with an Agent step fires at most once per clock hour. Start with another step to schedule it more often."

const cronProblem = (expression: string, timezone: string, graph?: string): string | null => {
	const reading = readCron(expression, timezone)
	if (reading._tag === "Unusable") {
		return reading.problem
	}
	return reading.cron.minutes.size === 1 || workflowCanFireEveryMinute(graph) ? null : AGENT_HOURLY
}

export const isUsableSchedule = (expression: string, timezone: string, graph?: string): boolean =>
	cronProblem(expression, timezone, graph) === null

/**
 * Why a schedule cannot be used, naming the part to fix, or null when it can. Given `nowMs`, the
 * moment a schedule is set, a one-time schedule at or before it is refused, since it would never fire.
 */
export const automationScheduleProblem = (
	schedule: AutomationSchedule | null,
	graph?: string,
	nowMs?: number,
): string | null => {
	if (schedule === null) {
		return null
	}
	if (schedule.type === "once") {
		return schedule.at <= 0
			? "A one-time schedule's at must be a UTC time on a date that exists, such as 2027-01-05T14:00:00Z."
			: nowMs !== undefined && schedule.at <= nowMs
				? `A one-time schedule's at, ${new Date(schedule.at).toISOString()}, is in the past. Pick a later UTC time.`
				: null
	}
	return cronProblem(schedule.expression, schedule.timezone, graph)
}

export const isUsableAutomationSchedule = (
	schedule: AutomationSchedule | null,
	graph?: string,
): boolean => automationScheduleProblem(schedule, graph) === null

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
