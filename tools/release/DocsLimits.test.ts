import { readFile } from "node:fs/promises"
import { MAX_TOOL_CALLS_PER_TURN } from "@checkfu/pi/session-protocol"
import { RESERVED_TOOL_NAMES } from "@checkfu/sdk/Api"
import {
	MAX_EVAL_CASES,
	MAX_EVAL_GRADERS,
	MAX_FILE_BYTES,
	MAX_FILE_LIFETIME_SECONDS,
	MAX_IMPORTED_MESSAGES_PER_CALL,
	MAX_PART_UPLOAD_FILE_BYTES,
	MAX_SCHEDULED_USER_MESSAGES,
	MIN_FILE_LIFETIME_SECONDS,
} from "@checkfu/sdk/Limits"
import { BUILTIN_TOOL_NAMES } from "@checkfu/sdk/Schemas"
import { expect, it } from "vitest"
import { DEFAULT_TURN_TIMEOUT_MS } from "../../packages/domain/src/Session/Harness.external.ts"

const doc = (path: string) => readFile(new URL(`../../apps/docs/${path}`, import.meta.url), "utf8")

const row = (page: string, label: string): string => {
	const line = page.split("\n").find((candidate) => candidate.startsWith(`| ${label} `))
	if (line === undefined) {
		throw new Error(`Expected a limits row named ${label}.`)
	}
	return line
}

it("states a turn's tool call cap and deadline as the code enforces them, on the limits and budgets pages", async () => {
	const minutes = DEFAULT_TURN_TIMEOUT_MS / 60_000
	const limits = await doc("reference/limits.mdx")
	expect(row(limits, "Tool calls per turn").split("|")[2]?.trim()).toBe(
		String(MAX_TOOL_CALLS_PER_TURN),
	)
	expect(row(limits, "Turn deadline")).toContain(`| ${minutes} minutes from start or resume`)
	const budgets = await doc("concepts/budgets.mdx")
	expect(budgets).toContain(
		`a turn is bounded by ${MAX_TOOL_CALLS_PER_TURN} tool calls and by a deadline of ${minutes} minutes`,
	)
	expect(budgets).not.toContain("no artificial turn ceiling")
})

it("names every reserved tool name, and describes every built-in tool", async () => {
	const limits = await doc("reference/limits.mdx")
	const listed = /reserved names \(([^)]*)\)/u.exec(limits)?.[1] ?? ""
	expect(new Set(Array.from(listed.matchAll(/`([^`]+)`/gu), ([, name]) => name))).toEqual(
		new Set(RESERVED_TOOL_NAMES),
	)
	const table = (await doc("concepts/tools.mdx")).split("## Built-in tools")[1]?.split("\n\n")[1]
	for (const name of BUILTIN_TOOL_NAMES) {
		expect(table).toContain(`\`${name}\``)
	}
})

it("states the eval, schedule and import limits the API enforces", async () => {
	const limits = await doc("reference/limits.mdx")
	const value = (label: string) => row(limits, label).split("|")[2]?.trim()
	expect(value("Eval set")).toContain(`${MAX_EVAL_CASES} cases, ${MAX_EVAL_GRADERS} graders`)
	expect(value("Scheduled messages waiting")).toBe(String(MAX_SCHEDULED_USER_MESSAGES))
	expect(value("Imported messages per call")).toBe(
		MAX_IMPORTED_MESSAGES_PER_CALL.toLocaleString("en"),
	)
})

it("states the File sizes and lifetimes the API enforces", async () => {
	const limits = await doc("reference/limits.mdx")
	const mib = (bytes: number) => `${bytes / (1024 * 1024)} MiB`
	const seconds = (value: number) => `${value.toLocaleString("en")} seconds`
	expect(row(limits, "File size")).toContain(
		`| ${mib(MAX_FILE_BYTES)} in one request, ${mib(MAX_PART_UPLOAD_FILE_BYTES)} in parts `,
	)
	expect(row(limits, "File TTL")).toContain(
		`| ${seconds(MIN_FILE_LIFETIME_SECONDS)} (1 hour) to ${seconds(MAX_FILE_LIFETIME_SECONDS)} (365 days) `,
	)
})
