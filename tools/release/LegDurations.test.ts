import { readFileSync } from "node:fs"
import { expect, it } from "vitest"
import {
	closeToLimit,
	DEFAULT_JOB_TIMEOUT,
	DEFAULT_STEP_TIMEOUT,
	legLimits,
	measure,
	percentile,
} from "./LegDurations.ts"

const ci = readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8")

it("reads a step limit and a job limit for every workerd leg in ci.yml", () => {
	const limits = legLimits(ci)
	expect(limits.length).toBeGreaterThan(10)
	for (const limit of limits) {
		expect(limit.timeout, limit.name).toBeGreaterThan(0)
		expect(limit.jobTimeout, limit.name).toBeGreaterThan(limit.timeout)
	}
})

it("uses the same default limits as ci.yml", () => {
	expect(ci).toContain(`timeout-minutes: \${{ matrix.leg.timeout || ${DEFAULT_STEP_TIMEOUT} }}`)
	expect(ci).toContain(`timeout-minutes: \${{ matrix.leg.jobTimeout || ${DEFAULT_JOB_TIMEOUT} }}`)
})

it("takes the nearest-rank percentile", () => {
	const minutes = [5, 1, 4, 2, 3, 6, 7, 8, 9, 10]
	expect(percentile(minutes, 0.5)).toBe(5)
	expect(percentile(minutes, 0.95)).toBe(10)
	expect(percentile([], 0.95)).toBe(0)
})

it("flags a leg whose 95th percentile passes two thirds of its step limit", () => {
	const limits = [
		{ name: "fast", timeout: 30, jobTimeout: 45 },
		{ name: "close", timeout: 15, jobTimeout: 30 },
		{ name: "unmeasured", timeout: 10, jobTimeout: 25 },
	]
	const measured = measure(
		limits,
		new Map([
			["fast", [8, 9, 10]],
			["close", [9, 10, 11]],
		]),
	)
	expect(measured.filter(closeToLimit).map((row) => row.leg)).toEqual(["close"])
})
