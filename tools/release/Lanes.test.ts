import { readFileSync } from "node:fs"
import * as Schema from "effect/Schema"
import { expect, it } from "vitest"
import { parse } from "yaml"
import { groupNames, groups } from "./Journeys.ts"
import { catalog, FULL, MACHINES, NIGHTLY, plan, SLOTS, SPLIT } from "./Lanes.ts"
import type { Event } from "./Lanes.ts"

const Workflow = Schema.Struct({
	jobs: Schema.Record(
		Schema.String,
		Schema.Struct({
			strategy: Schema.optionalKey(
				Schema.Struct({ matrix: Schema.Struct({ lane: Schema.Array(Schema.Int) }) }),
			),
		}),
	),
})

const workflow = Schema.decodeUnknownSync(Workflow)(
	parse(readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8")),
)

const events: ReadonlyArray<Event> = ["push", "pull_request", "merge_group", "nightly"]

it("lists in ci.yml exactly the lanes the plan has, and a run holds at most ten machines", () => {
	expect(workflow.jobs["main"]?.strategy?.matrix.lane).toEqual(
		[...Array(MACHINES.push).keys()].map((n) => n + 1),
	)
	expect(workflow.jobs["pr"]?.strategy?.matrix.lane).toEqual(
		[...Array(MACHINES.pull_request).keys()].map((n) => n + 1),
	)
	for (const event of events) {
		expect(MACHINES[event], event).toBeLessThanOrEqual(10)
		expect(plan(event), event).toHaveLength(MACHINES[event])
	}
})

it("puts every item on exactly one lane, whatever the event", () => {
	for (const event of events) {
		const ids = plan(event).flatMap((lane) => lane.items.map((each) => each.id))
		expect(ids.toSorted(), event).toEqual(
			catalog(event)
				.map((each) => each.id)
				.toSorted(),
		)
		expect(new Set(ids).size, event).toBe(ids.length)
	}
})

it("runs every Workerd file of every group, with the group's own tags, once on main", () => {
	// a split file is one file run in parts: count it once
	const later = new Set(
		Object.entries(SPLIT).flatMap(([name, parts]) =>
			parts.slice(1).map((part) => `workerd:${name}/${part.label}`),
		),
	)
	const run = catalog("push")
		.filter((each) => !later.has(each.id))
		.flatMap((each) =>
			each.commands.flatMap((command) => command.argv.filter((arg) => arg.endsWith(".workerd.ts"))),
		)
	const wanted = groupNames
		.filter((name) => groups[name].script === "test:workerd" && !NIGHTLY.has(name))
		.flatMap((name) => groups[name].files)
	expect(run.toSorted()).toEqual([...wanted].toSorted())
	for (const each of catalog("push")) {
		const argv = each.commands.flatMap((command) => command.argv)
		const files = argv.filter((arg) => arg.endsWith(".workerd.ts"))
		if (files.length === 0) {
			continue
		}
		const group = groupNames.find(
			(name) =>
				groups[name].script === "test:workerd" &&
				files.every((file) => (groups[name].files as ReadonlyArray<string>).includes(file)) &&
				(argv.includes("--tagsFilter")
					? !FULL.has(name) && argv.at(-1) === groups[name].tag
					: FULL.has(name)),
		)
		expect(group, each.id).toBeDefined()
	}
})

it("splits a file only so that each of its tests runs exactly once", () => {
	for (const [name, parts] of Object.entries(SPLIT)) {
		const source = readFileSync(
			new URL(`../../apps/api/test/workerd/${name}.workerd.ts`, import.meta.url),
			"utf8",
		)
		const tests = [...source.matchAll(/^\s*it\(\s*"([^"]+)"/gmu)].map((match) => match[1] ?? "")
		expect(tests.length, name).toBeGreaterThan(1)
		for (const test of tests) {
			expect(
				parts.filter((part) => new RegExp(part.pattern, "u").test(test)),
				test,
			).toHaveLength(1)
		}
		const argv = catalog("push").flatMap((each) =>
			each.id.startsWith(`workerd:${name}/`)
				? each.commands.flatMap((command) => command.argv)
				: [],
		)
		expect(
			argv.filter((arg) => arg === "-t"),
			name,
		).toHaveLength(parts.length)
	}
})

// The files that wait on real time leave the per-push run, and run in `alarm-tests.yml` instead.
it("runs every file of the nightly groups in the nightly run, and none of them on main", () => {
	const nightly = catalog("nightly").flatMap((each) =>
		each.commands.flatMap((command) => command.argv.filter((arg) => arg.endsWith(".workerd.ts"))),
	)
	const wanted = [...NIGHTLY].flatMap((name) => groups[name].files)
	expect(wanted.length).toBeGreaterThan(0)
	expect(nightly.toSorted()).toEqual([...wanted].toSorted())
	const onMain = new Set(
		catalog("push").flatMap((each) => each.commands.flatMap((command) => command.argv)),
	)
	for (const file of wanted) {
		expect(onMain.has(file), file).toBe(false)
	}
})

it("runs every other journey group and every browser file on main", () => {
	const ids = new Set(catalog("push").map((each) => each.id))
	for (const name of ["clients", "ui", "conformance", "mcp", "api"]) {
		expect(ids.has(`journeys:${name}`), name).toBe(true)
	}
	const browser = [...ids].filter((id) => id.startsWith("browser:"))
	expect(browser.length).toBeGreaterThan(100)
	expect(new Set(browser).size).toBe(browser.length)
})

it("keeps the checks, the packages and the pre-merge Workerd files on a pull request", () => {
	const ids = catalog("pull_request").map((each) => each.id)
	expect(ids).toEqual(
		expect.arrayContaining([
			"static",
			"typecheck",
			"packages:api",
			"packages:cli",
			"packages:rest",
		]),
	)
	expect(ids.filter((id) => id.startsWith("pr:"))).toHaveLength(6)
})

it("never holds more of a machine than it has", () => {
	for (const event of events) {
		for (const each of catalog(event)) {
			expect(each.slots, each.id).toBeLessThanOrEqual(SLOTS)
		}
	}
})

it("keeps the browsers on a few machines: only they install Chrome and build the app", () => {
	const chrome = plan("push").filter((lane) => lane.needs.has("chrome"))
	expect(chrome.length).toBeGreaterThan(0)
	expect(chrome.length).toBeLessThanOrEqual(3)
})
