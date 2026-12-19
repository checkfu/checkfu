import { readdirSync } from "node:fs"
import { groups } from "./Journeys.ts"
import type { Group } from "./Journeys.ts"
import weightsOf from "./LaneWeights.json" with { type: "json" }

// The CI lane plan, in one place. A run of CI is a handful of machines, not a job per test group:
// the workflow lists lane numbers only, and `LaneRun.ts` runs the items this file puts on each. An
// item is one unit of work (a test file, a group of files that must stay in order, a check); a
// machine has three slots and runs three items side by side, since a Workerd file leaves most of
// a four-core runner idle. Weights are seconds on an idle machine, measured from a green main run
// (`LaneWeights.json`); an item without one weighs the median of its kind.

export type Event = "push" | "pull_request" | "merge_group"

/** What an item needs of its machine beyond the repository. */
export type Need = "docker" | "chrome"

export interface Command {
	readonly argv: ReadonlyArray<string>
	readonly cwd?: string
	readonly env?: Readonly<Record<string, string>>
}

export interface Item {
	/** unique, and the key of its weight */
	readonly id: string
	readonly seconds: number
	/** how many of a machine's slots it holds while it runs: a check that needs the memory holds all */
	readonly slots: 1 | 2 | 3
	/** run in order; every command runs even when an earlier one failed, as the separate steps did */
	readonly commands: ReadonlyArray<Command>
	readonly needs: ReadonlyArray<Need>
	/** kills the item: about 2.5 times its weight, at least six minutes */
	readonly limitMinutes: number
}

export const SLOTS = 3
export const SETUP_SECONDS = 60
export const CHROME_SECONDS = 60

const weights: Readonly<Record<string, number>> = weightsOf

const weightOf = (id: string, fallback: number): number => weights[id] ?? fallback

const item = (
	id: string,
	fallback: number,
	rest: Pick<Item, "commands"> & Partial<Pick<Item, "slots" | "needs">>,
): Item => {
	const seconds = weightOf(id, fallback)
	return {
		id,
		seconds,
		slots: rest.slots ?? 1,
		commands: rest.commands,
		needs: rest.needs ?? [],
		limitMinutes: Math.max(6, Math.ceil((seconds * 2.5) / 60)),
	}
}

const bun = (...argv: ReadonlyArray<string>): Command => ({ argv: ["bun", ...argv] })

/** Groups whose tests all run, tagged or not: the ones the matrix gave `--full`. */
export const FULL: ReadonlySet<Group> = new Set<Group>([
	"project",
	"workflow-tools",
	"machines",
	"harness-automations",
	"harness-recipes",
	"harness-connections",
	"crash-recovery",
	"workerd-rest",
	"tool-contract",
	"sandboxes",
	"provider-turns",
])

/** Groups whose files share Docker state: one item runs them in order. */
const IN_ORDER: ReadonlySet<Group> = new Set<Group>(["machines", "sandboxes"])

const fileId = (file: string) => file.replace(/^test\//u, "").replace(/\.workerd\.ts$/u, "")

const reportDirectory = process.env["CHECKFU_JOURNEY_REPORT_DIR"]

const workerdCommand = (group: Group, files: ReadonlyArray<string>): Command => {
	const { cwd, script, tag } = groups[group]
	return {
		argv: [
			"bun",
			"run",
			"--cwd",
			cwd,
			script,
			...files,
			...(FULL.has(group) ? [] : ["--tagsFilter", tag]),
			// the Automation harness keeps its results for a week, one file for each test file
			...(group === "harness-automations" && reportDirectory !== undefined
				? [
						"--reporter=default",
						"--reporter=json",
						`--outputFile.json=${reportDirectory}/${files.map(fileId).join("-").replaceAll("/", "-")}.json`,
					]
				: []),
		],
		env: { CHECKFU_PROVE: "1" },
	}
}

const workerdItems = (): ReadonlyArray<Item> =>
	(Object.keys(groups) as ReadonlyArray<Group>)
		.filter((group) => groups[group].script === "test:workerd")
		.flatMap((group) => {
			const files = groups[group].files as ReadonlyArray<string>
			const name = (file: string) => fileId(file).replace(/^workerd\//u, "")
			return IN_ORDER.has(group)
				? [
						item(
							`workerd:${group}`,
							files.reduce((sum, file) => sum + weightOf(`workerd:${name(file)}`, 60), 0),
							{ commands: [workerdCommand(group, files)], needs: ["docker"] },
						),
					]
				: files.map((file) =>
						item(`workerd:${name(file)}`, 60, {
							commands: [workerdCommand(group, [file])],
							needs: ["docker"],
						}),
					)
		})

// A file two groups both run, each for its own tag, is two items of one weight.
const unique = (items: ReadonlyArray<Item>): ReadonlyArray<Item> => {
	const seen = new Map<string, number>()
	return items.map((each) => {
		const n = (seen.get(each.id) ?? 0) + 1
		seen.set(each.id, n)
		return n === 1 ? each : { ...each, id: `${each.id}#${n}` }
	})
}

// `browser` names two prefixes, not files: the files they match are listed from the directory.
const browserFiles = (group: "browser" | "browser-rest"): ReadonlyArray<string> =>
	group === "browser-rest"
		? (groups[group].files as ReadonlyArray<string>)
		: readdirSync(new URL("../../apps/app/test/", import.meta.url))
				.map((name) => `test/${name}`)
				.filter(
					(file) =>
						file.endsWith(".test.ts") &&
						(groups[group].files as ReadonlyArray<string>).some((prefix) =>
							file.startsWith(prefix),
						),
				)
				.toSorted()

const browserItems = (): ReadonlyArray<Item> =>
	(["browser", "browser-rest"] as const).flatMap((group) =>
		browserFiles(group).map((file) =>
			item(`browser:${file.replace(/^test\//u, "").replace(/\.test\.ts$/u, "")}`, 28, {
				commands: [
					{
						argv: [
							"bun",
							"run",
							"--cwd",
							groups[group].cwd,
							groups[group].script,
							file,
							"--tagsFilter",
							groups[group].tag,
						],
						env: { CHECKFU_PROVE: "1", CHECKFU_REQUIRE_BROWSER: "1" },
					},
				],
				needs: ["chrome"],
			}),
		),
	)

const journeyItems = (): ReadonlyArray<Item> =>
	(["clients", "ui", "conformance", "mcp", "api"] as const).map((group) =>
		item(`journeys:${group}`, 30, { commands: [bun("run", "verify", group)] }),
	)

const turbo = (filter: ReadonlyArray<string>, event: Event): Command => ({
	argv: [
		"bun",
		"x",
		"turbo",
		"run",
		"test",
		...(event === "push" ? [] : ["--affected"]),
		"--continue",
		"--concurrency=1",
		...filter,
	],
})

const packageItems = (event: Event): ReadonlyArray<Item> => [
	item("packages:api", 140, {
		commands: [turbo(["--filter=@checkfu/api"], event), bun("run", "test:bun")],
	}),
	item("packages:cli", 180, {
		commands: [
			turbo(["--filter=@checkfu/cli", "--filter=@checkfu/release"], event),
			...(event === "push"
				? []
				: [
						{
							argv: [
								"bun",
								"x",
								"turbo",
								"run",
								"test:docs",
								"--affected",
								"--filter=@checkfu/release",
							],
						},
					]),
		],
	}),
	item("packages:rest", 185, {
		commands: [
			turbo(
				["--filter=!@checkfu/api", "--filter=!@checkfu/cli", "--filter=!@checkfu/release"],
				event,
			),
		],
	}),
]

const staticItem = (event: Event): Item =>
	item("static", 150, {
		slots: 3,
		commands: [
			...(event === "push"
				? []
				: [bun("tools/forge/src/CheckPrPolicy.ts"), bun("tools/release/ReleaseNotes.ts")]),
			bun("run", "generate:check"),
			bun("run", "surface:check"),
			bun("run", "bench:metrics:check"),
			bun("run", "format:check"),
			// Type-aware lint's Go checker peaked at 13.6 GB of a 16 GB runner: the soft limit makes it
			// collect sooner, and the item holds the whole machine while it runs.
			{ argv: ["bun", "run", "lint"], env: { GOMEMLIMIT: "6GiB" } },
			bun("run", "test:hooks"),
			{ argv: ["bun", "run", "knip"], env: { CHECKFU_PROVE: "1" } },
		],
	})

const typecheckItem = (): Item =>
	item("typecheck", 190, { slots: 2, commands: [bun("run", "typecheck")] })

const domainItem = (): Item =>
	item("domain", 25, {
		commands: [
			{
				argv: [
					"bun",
					"x",
					"vitest",
					"run",
					"test/SessionState.test.ts",
					"test/SessionStore.test.ts",
					"test/TenantStore.test.ts",
					"test/RepoLineage.test.ts",
					"test/RepoClient.test.ts",
					"test/RepoWorkspaceDisk.test.ts",
					"test/LeanWorkersBundle.test.ts",
				],
				cwd: "apps/api",
			},
		],
	})

/** The pre-merge Workerd files: the reference Pi leg and the cheap budget and recovery ones. */
const PR_FILES = [
	"PiSession",
	"TurnBudget",
	"ContainerStorageProxy",
	"ScriptedRecoverySpend",
	"PromptCache",
	"OutboxCrash",
] as const

const prItems = (): ReadonlyArray<Item> =>
	PR_FILES.map((name) =>
		item(`pr:${name}`, weightOf(`workerd:${name}`, 60), {
			commands: [
				{
					argv: [
						"bun",
						"run",
						"--cwd",
						"apps/api",
						"test:workerd",
						`test/workerd/${name}.workerd.ts`,
					],
				},
			],
			needs: name === "PiSession" ? ["docker"] : [],
		}),
	)

/** Every item an event runs. */
export const catalog = (event: Event): ReadonlyArray<Item> =>
	event === "push"
		? unique([
				staticItem(event),
				typecheckItem(),
				...packageItems(event),
				domainItem(),
				...journeyItems(),
				...workerdItems(),
				...browserItems(),
			])
		: [staticItem(event), typecheckItem(), ...packageItems(event), ...prItems()]

export interface Lane {
	readonly number: number
	readonly items: ReadonlyArray<Item>
	/** slot-seconds spread over the slots, and never less than the longest item */
	readonly seconds: number
	readonly needs: ReadonlySet<Need>
}

const cost = (each: Item) => (each.seconds * each.slots) / SLOTS

const seconds = (items: ReadonlyArray<Item>) =>
	SETUP_SECONDS +
	(items.some((each) => each.needs.includes("chrome")) ? CHROME_SECONDS : 0) +
	Math.max(
		items.reduce((sum, each) => sum + cost(each), 0),
		...items.map((each) => each.seconds),
	)

const lanesOf = (bins: ReadonlyArray<ReadonlyArray<Item>>): ReadonlyArray<Lane> =>
	bins.map((items, index) => ({
		number: index + 1,
		items,
		seconds: seconds(items),
		needs: new Set(items.flatMap((each) => each.needs)),
	}))

const heaviest = (items: ReadonlyArray<Item>) =>
	items.toSorted((a, b) => b.seconds * b.slots - a.seconds * a.slots || a.id.localeCompare(b.id))

/** Longest first onto the machine that is done soonest, starting from what `bins` already hold. */
const fill = (
	bins: Array<Array<Item>>,
	items: ReadonlyArray<Item>,
	among: ReadonlyArray<number>,
) => {
	for (const each of heaviest(items)) {
		const target = among.reduce((best, bin) =>
			seconds([...(bins[bin] ?? []), each]) < seconds([...(bins[best] ?? []), each]) ? bin : best,
		)
		bins[target]?.push(each)
	}
}

/**
 * The items spread over `machines` machines. Browser files go to a few machines of their own, so
 * only those install Chrome and build the app; the rest fill every machine, longest item first.
 * The browser share is the one that makes the slowest machine soonest done.
 */
export const pack = (items: ReadonlyArray<Item>, machines: number): ReadonlyArray<Lane> => {
	const browser = items.filter((each) => each.needs.includes("chrome"))
	const others = items.filter((each) => !each.needs.includes("chrome"))
	const attempt = (share: number) => {
		const bins: Array<Array<Item>> = Array.from({ length: machines }, () => [])
		fill(bins, browser, [...Array(share).keys()])
		fill(bins, others, [...Array(machines).keys()])
		return lanesOf(bins)
	}
	const shares =
		browser.length === 0 ? [0] : [...Array(Math.max(1, machines - 1)).keys()].map((n) => n + 1)
	return shares
		.map(attempt)
		.reduce((best, each) =>
			Math.max(...each.map((lane) => lane.seconds)) < Math.max(...best.map((lane) => lane.seconds))
				? each
				: best,
		)
}

/** How many machines each event runs on: the free plan has twenty, and a run holds at most ten. */
export const MACHINES: Readonly<Record<Event, number>> = {
	push: 8,
	pull_request: 4,
	merge_group: 4,
}

export const plan = (event: Event): ReadonlyArray<Lane> => pack(catalog(event), MACHINES[event])
