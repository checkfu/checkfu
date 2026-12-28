import { describe, expect, it } from "@effect/vitest"
import * as Cron from "effect/Cron"
import * as DateTime from "effect/DateTime"
import type { AutomationNode } from "@checkfu/sdk/Schemas"
import {
	automationScheduleProblem,
	isUsableAutomationSchedule,
	messageRepeatProblem,
	upcomingOccurrences,
} from "../src/Automation/Schedule.ts"

const chain = (next: (from: number) => number | undefined, from: string, count: number) => {
	const found: Array<string> = []
	let at = Date.parse(from)
	while (found.length < count) {
		const following = next(at)
		if (following === undefined) {
			break
		}
		found.push(new Date(following).toISOString())
		at = following
	}
	return found
}

describe("schedule firings", () => {
	it("allows five-minute schedules only when the workflow starts outside an Agent step", () => {
		const schedule = { type: "cron", expression: "*/5 * * * *", timezone: "UTC" } as const
		const graph = (node: AutomationNode) =>
			JSON.stringify({ start: "first", nodes: { first: node } })
		const code = graph({ type: "code", script: "return 1", then: { out: null, error: null } })
		expect(isUsableAutomationSchedule(schedule, code)).toBe(true)
		expect(isUsableAutomationSchedule(schedule, graph({ type: "agent" }))).toBe(false)
		expect(isUsableAutomationSchedule(schedule)).toBe(false)
		expect(isUsableAutomationSchedule({ ...schedule, expression: "*/30 * * * * *" }, code)).toBe(
			false,
		)
		const times = upcomingOccurrences(schedule.expression, schedule.timezone, 0, 3)
		expect(times).toEqual([300_000, 600_000, 900_000])
	})

	it("match Effect's own search in the zone, across daylight-saving changes of an hour, half an hour and 45 minutes", () => {
		const zones = ["America/New_York", "Australia/Lord_Howe", "Pacific/Chatham", "Europe/London"]
		const expressions = ["15 2 * * *", "30 1 * * *", "45 * * * *", "0 2 * 3 0", "0 9 * * 1-5"]
		const anchors = ["2026-03-07T12:00:00Z", "2026-03-29T00:30:00Z", "2026-10-03T13:00:00Z"]
		for (const timezone of zones) {
			const zone = DateTime.zoneMakeNamedUnsafe(timezone)
			for (const expression of expressions) {
				const cron = Cron.parseUnsafe(expression, zone)
				for (const anchor of anchors) {
					const effect = chain((from) => Cron.next(cron, from).getTime(), anchor, 20)
					const ours = chain(
						(from) => upcomingOccurrences(expression, timezone, from, 1)[0],
						anchor,
						20,
					)
					expect([timezone, expression, anchor, ours]).toEqual([
						timezone,
						expression,
						anchor,
						effect,
					])
					const atOnce = upcomingOccurrences(expression, timezone, Date.parse(anchor), 20).map(
						(at) => new Date(at).toISOString(),
					)
					expect([timezone, expression, anchor, atOnce]).toEqual([
						timezone,
						expression,
						anchor,
						effect,
					])
				}
			}
		}
	})

	it("keeps real firings before a shifted one in a half-hour gap, including one-at-a-time polling", () => {
		const from = "2026-10-03T15:20:00Z"
		const times = (after: number, count: number) =>
			upcomingOccurrences("10,35 2 * * *", "Australia/Lord_Howe", after, count)
		const expected = [
			"2026-10-03T15:35:00.000Z",
			"2026-10-03T15:40:00.000Z",
			"2026-10-04T15:10:00.000Z",
		]
		expect(times(Date.parse(from), 3).map((at) => new Date(at).toISOString())).toEqual(expected)
		expect(chain((at) => times(at, 1)[0], from, 3)).toEqual(expected)
		expect(
			upcomingOccurrences("10,40 2 * * *", "Australia/Lord_Howe", Date.parse(from), 2).map((at) =>
				new Date(at).toISOString(),
			),
		).toEqual([expected[1], expected[2]])
	})
	it("still lists a firing that a daylight-saving gap moved past the starting point", () => {
		const ny = DateTime.zoneMakeNamedUnsafe("America/New_York")
		const from = Date.parse("2026-03-08T07:05:00Z")
		expect(
			new Date(Cron.next(Cron.parseUnsafe("15 2 * * *", ny), from).getTime()).toISOString(),
		).toBe("2026-03-09T06:15:00.000Z")
		expect(
			upcomingOccurrences("15 2 * * *", "America/New_York", from, 2).map((at) =>
				new Date(at).toISOString(),
			),
		).toEqual(["2026-03-08T07:15:00.000Z", "2026-03-09T06:15:00.000Z"])
	})

	it("fires once for each time in the hour that the clocks repeat, the first time round", () => {
		const from = Date.parse("2027-11-07T04:59:00Z")
		const next = (expression: string, count: number) =>
			upcomingOccurrences(expression, "America/New_York", from, count).map((at) =>
				new Date(at).toISOString(),
			)
		expect(next("*/30 * * * *", 3)).toEqual([
			"2027-11-07T05:00:00.000Z",
			"2027-11-07T05:30:00.000Z",
			"2027-11-07T07:00:00.000Z",
		])
		expect(next("30 1 * * *", 2)).toEqual(["2027-11-07T05:30:00.000Z", "2027-11-08T06:30:00.000Z"])
		expect(
			upcomingOccurrences(
				"*/30 * * * *",
				"America/New_York",
				Date.parse("2027-11-07T06:10:00Z"),
				1,
			).map((at) => new Date(at).toISOString()),
		).toEqual(["2027-11-07T07:00:00.000Z"])
	})

	it("returns no firings for a count that is not a positive whole number, without searching", () => {
		for (const count of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
			expect([count, upcomingOccurrences("0 9 * * *", "UTC", 0, count)]).toEqual([count, []])
		}
		expect(upcomingOccurrences("0 9 * * *", "UTC", 0, 2)).toHaveLength(2)
	})

	it("finds a sparse schedule's firings in the zone without a long search", () => {
		const firings = upcomingOccurrences(
			"59 23 29 2 */7",
			"America/New_York",
			Date.parse("2026-01-01T00:00:00Z"),
			5,
		).map((at) => new Date(at).toISOString())
		expect(firings).toEqual([
			"2032-03-01T04:59:00.000Z",
			"2060-03-01T04:59:00.000Z",
			"2088-03-01T04:59:00.000Z",
			"2128-03-01T04:59:00.000Z",
			"2156-03-01T04:59:00.000Z",
		])
		const ny = DateTime.zoneMakeNamedUnsafe("America/New_York")
		expect(
			chain(
				(from) => Cron.next(Cron.parseUnsafe("59 23 29 2 */7", ny), from).getTime(),
				"2026-01-01T00:00:00Z",
				2,
			),
		).toEqual(firings.slice(0, 2))
	})

	it("names the part of a schedule that makes it unusable", () => {
		const cron = (expression: string, timezone = "UTC") =>
			automationScheduleProblem({ type: "cron", expression, timezone })
		expect(cron("*/5 * * * *")).toBe(
			"An Automation that starts with an Agent step fires at most once per clock hour. Start with another step to schedule it more often.",
		)
		expect(cron("0 9 * * 1-5", "Mars/Base")).toBe(
			"Mars/Base is not an IANA time zone name such as America/New_York.",
		)
		expect(cron("0 9 * * 1-5", "+05:00")).toBe(
			"+05:00 is not an IANA time zone name such as America/New_York.",
		)
		expect(cron("61 * * * *")).toBe(
			'The cron expression "61 * * * *" is unusable at "61": expected a value between 0 and 59.',
		)
		expect(cron("0 9 * *")).toBe(
			'A cron expression has 5 fields (minute hour day month weekday); "0 9 * *" has 4.',
		)
		expect(cron("@daily")).toBe(
			'A cron expression has 5 fields (minute hour day month weekday); "@daily" has 1.',
		)
		expect(cron("0 0 30 2 *")).toBe(
			'The cron expression "0 0 30 2 *" never fires: no date matches it.',
		)
		expect(cron("*/30 * * * * *")).toBe(
			'The cron expression "*/30 * * * * *" fires more than once a minute. Leave out the seconds field.',
		)
		expect(automationScheduleProblem({ type: "once", at: 0 })).toBe(
			"A one-time schedule's at must be a UTC time on a date that exists, such as 2027-01-05T14:00:00Z.",
		)
		const at = Date.parse("2027-01-05T14:00:00Z")
		expect(automationScheduleProblem({ type: "once", at }, undefined, at)).toBe(
			"A one-time schedule's at, 2027-01-05T14:00:00.000Z, is in the past. Pick a later UTC time.",
		)
		expect(automationScheduleProblem({ type: "once", at }, undefined, at - 1)).toBeNull()
		expect(automationScheduleProblem({ type: "once", at })).toBeNull()
		expect(cron("0 9 * * 1-5", "America/New_York")).toBeNull()
		expect(automationScheduleProblem(null)).toBeNull()
	})

	it("lets a message repeat at most once per clock hour", () => {
		expect(messageRepeatProblem("0 9 * * 1-5", "America/New_York")).toBeNull()
		expect(messageRepeatProblem("30 * * * *", "UTC")).toBeNull()
		expect(messageRepeatProblem("*/30 * * * *", "UTC")).toBe(
			'A repeating message is sent at most once per clock hour; "*/30 * * * *" matches more than one minute.',
		)
		expect(messageRepeatProblem("0 9 * * *", "+05:00")).toBe(
			"+05:00 is not an IANA time zone name such as America/New_York.",
		)
	})
})
