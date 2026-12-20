import { spawnSync } from "node:child_process"
import { readdirSync, readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { runsFromSource } from "../src/Compatibility.ts"

// A Worker's compatibility date and flags decide how the runtime behaves, so production and the
// fixtures that stand in for it must agree: the date comes from Compatibility.ts alone, and every
// flag is one production sets.

const PRODUCTION_FLAGS = new Set(["global_fetch_strictly_public"])

const repo = new URL("../../../", import.meta.url)

const filesUnder = (dir: string): ReadonlyArray<string> =>
	readdirSync(new URL(dir, repo), { recursive: true, encoding: "utf8" })
		.filter((file) => file.endsWith(".ts"))
		.map((file) => `${dir}${file}`)

const WORKER_SOURCES = [
	"alchemy.run.ts",
	...filesUnder("apps/api/src/"),
	...filesUnder("apps/api/test/workerd/"),
]

const COMPATIBILITY = /compatibility:\s*\{(?<body>[^}]*)\}/gu

interface CompatibilitySetting {
	readonly file: string
	readonly date: string | undefined
	readonly flags: ReadonlyArray<string>
}

const compatibilitySettings = (file: string, source: string): ReadonlyArray<CompatibilitySetting> =>
	[...source.matchAll(COMPATIBILITY)].map((match) => {
		const body = match.groups?.body ?? ""
		return {
			file,
			date: /\bdate:\s*(?<date>[^,\s}]+)/u.exec(body)?.groups?.date,
			flags: [
				...(/\bflags:\s*\[(?<flags>[^\]]*)\]/u.exec(body)?.groups?.flags ?? "").matchAll(
					/"(?<flag>[^"]+)"/gu,
				),
			].map((flag) => flag.groups?.flag ?? ""),
		}
	})

const problems = (setting: CompatibilitySetting): ReadonlyArray<string> => [
	...(setting.date === undefined ||
	setting.date === "COMPATIBILITY_DATE" ||
	setting.file === "apps/api/src/Compatibility.ts"
		? []
		: [`${setting.file} sets its date to ${setting.date}, not COMPATIBILITY_DATE.`]),
	...setting.flags
		.filter((flag) => !PRODUCTION_FLAGS.has(flag))
		.map((flag) => `${setting.file} sets ${flag}, a flag production does not.`),
]

const settings = WORKER_SOURCES.flatMap((file) =>
	compatibilitySettings(file, readFileSync(new URL(file, repo), "utf8")),
)

describe("Worker compatibility", () => {
	it("reads every Worker's date from Compatibility.ts and sets only production's flags", () => {
		expect(settings.length).toBeGreaterThan(20)
		expect(settings.flatMap(problems)).toEqual([])
	})

	it("finds a literal date and a stray flag", () => {
		const [stray] = compatibilitySettings(
			"Fixture.ts",
			'compatibility: { date: "2026-12-01", flags: ["nodejs_compat"] },',
		)
		expect(stray).toEqual({ file: "Fixture.ts", date: '"2026-12-01"', flags: ["nodejs_compat"] })
		expect(problems(stray ?? { file: "", date: undefined, flags: [] })).toEqual([
			'Fixture.ts sets its date to "2026-12-01", not COMPATIBILITY_DATE.',
			"Fixture.ts sets nodejs_compat, a flag production does not.",
		])
	})
})

describe("a module that runs from source", () => {
	it("is told apart from the built package by its path, whatever query the dev loader adds", () => {
		expect(
			runsFromSource(
				"file:///repo/apps/api/src/ApiWorker.ts?alchemy-import-namespace=67050c3a-49ab-4806",
			),
		).toBe(true)
		expect(runsFromSource("file:///repo/node_modules/@checkfu/api/dist/src/ApiWorker.js")).toBe(
			false,
		)
	})

	it("is decided only through runsFromSource", () => {
		const raw = spawnSync(
			"git",
			["grep", "-l", "-F", `import.meta.url.${"endsWith"}(`, "--", "apps", "packages", "tools"],
			{ cwd: repo, encoding: "utf8" },
		).stdout.trim()
		expect(raw).toBe("")
	})
})
