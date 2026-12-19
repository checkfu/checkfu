import { spawn, spawnSync } from "node:child_process"
import { mkdirSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { MACHINES, plan, SLOTS } from "./Lanes.ts"
import type { Command, Event, Item, Lane } from "./Lanes.ts"

// `bun tools/release/LaneRun.ts <event> plan` prints every lane; `... run <n>` runs lane n's items,
// three at a time, and fails when any item did. `... needs <n> <chrome|docker|machines>` tells the
// workflow what the lane's machine must set up, from the same plan, so no list lives in the YAML.

const root = resolve(import.meta.dirname, "../..")

const isEvent = (text: string | undefined): text is Event =>
	text === "push" || text === "pull_request" || text === "merge_group"

interface Outcome {
	readonly item: Item
	readonly code: number
	readonly seconds: number
	readonly output: string
}

const runCommand = (command: Command, limitMs: number, sink: (text: string) => void) =>
	new Promise<number>((done) => {
		const child = spawn(command.argv[0] ?? "", command.argv.slice(1), {
			cwd: resolve(root, command.cwd ?? "."),
			env: { ...process.env, ...command.env },
			stdio: ["ignore", "pipe", "pipe"],
		})
		const stop = setTimeout(() => {
			sink(`\n::error::killed after ${Math.round(limitMs / 60000)} minutes\n`)
			child.kill("SIGKILL")
		}, limitMs)
		child.stdout.on("data", (chunk: Buffer) => sink(chunk.toString("utf8")))
		child.stderr.on("data", (chunk: Buffer) => sink(chunk.toString("utf8")))
		child.once("error", (error) => {
			sink(`${String(error)}\n`)
			clearTimeout(stop)
			done(1)
		})
		child.once("close", (code) => {
			clearTimeout(stop)
			done(code ?? 1)
		})
	})

// With CHECKFU_LANE_NAMESPACES set, each slot gets a network namespace of its own: its processes
// share no loopback port with another slot's, whatever ports their stacks ask for.
const namespaced = (command: Command, slot: number): Command => {
	if (process.env["CHECKFU_LANE_NAMESPACES"] !== "1") {
		return command
	}
	const name = `lane-slot-${slot}`
	spawnSync("sudo", ["ip", "netns", "add", name])
	spawnSync("sudo", ["ip", "netns", "exec", name, "ip", "link", "set", "lo", "up"])
	return {
		...command,
		argv: [
			"sudo",
			"ip",
			"netns",
			"exec",
			name,
			"sudo",
			"-u",
			process.env["USER"] ?? "runner",
			"-E",
			"env",
			`PATH=${process.env["PATH"] ?? ""}`,
			`HOME=${process.env["HOME"] ?? ""}`,
			...Object.entries(command.env ?? {}).map(([key, value]) => `${key}=${value}`),
			...command.argv,
		],
	}
}

const runItem = async (each: Item, slot: number): Promise<Outcome> => {
	const started = Date.now()
	let output = ""
	let code = 0
	for (const command of each.commands) {
		output += `$ ${command.argv.join(" ")}\n`
		const status = await runCommand(
			namespaced(command, slot),
			each.limitMinutes * 60_000,
			(text) => {
				output += text
			},
		)
		code = code === 0 ? status : code
	}
	return { item: each, code, seconds: Math.round((Date.now() - started) / 1000), output }
}

/** Runs the items with `SLOTS` slots: an item that holds more waits until that many are free. */
export const runLane = async (lane: Lane): Promise<ReadonlyArray<Outcome>> => {
	const queue = [...lane.items].toSorted((a, b) => b.seconds * b.slots - a.seconds * a.slots)
	const outcomes: Array<Outcome> = []
	const taken: Array<boolean> = Array.from({ length: SLOTS }, () => false)
	let free = SLOTS
	let running = 0
	await new Promise<void>((finished) => {
		const next = () => {
			while (queue.length > 0) {
				const head = queue.find((each) => each.slots <= free)
				if (head === undefined) {
					break
				}
				queue.splice(queue.indexOf(head), 1)
				free -= head.slots
				running += 1
				const held: Array<number> = []
				for (let slot = 0; held.length < head.slots; slot += 1) {
					if (taken[slot] !== true) {
						taken[slot] = true
						held.push(slot)
					}
				}
				void runItem(head, held[0] ?? 0).then((outcome) => {
					outcomes.push(outcome)
					for (const slot of held) {
						taken[slot] = false
					}
					free += head.slots
					running -= 1
					// the item's own output, whole and grouped, once it is done
					process.stdout.write(
						`::group::${outcome.code === 0 ? "ok" : "FAILED"} ${head.id} (${outcome.seconds}s)\n${outcome.output}\n::endgroup::\n`,
					)
					next()
				})
			}
			if (running === 0 && queue.length === 0) {
				finished()
			}
		}
		next()
	})
	return outcomes
}

const table = (lanes: ReadonlyArray<Lane>) =>
	lanes
		.map(
			(lane) =>
				`lane ${lane.number}: ${Math.round(lane.seconds / 60)} min, ${lane.items.length} items${lane.needs.size === 0 ? "" : ` (${[...lane.needs].join(", ")})`}\n${lane.items
					.map((each) => `  ${each.seconds}s x${each.slots} ${each.id}`)
					.join("\n")}`,
		)
		.join("\n")

const [event, action, number, need] = process.argv.slice(2)
if (!isEvent(event)) {
	throw new Error(
		"Usage: LaneRun.ts <push|pull_request|merge_group> <plan|run <n>|needs <n> <need>|count>",
	)
}
const lanes = plan(event)
if (action === "plan") {
	process.stdout.write(`${table(lanes)}\n`)
} else if (action === "count") {
	process.stdout.write(`${MACHINES[event]}\n`)
} else if (action === "needs") {
	const lane = lanes[Number(number) - 1]
	process.stdout.write(`${lane?.needs.has(need === "chrome" ? "chrome" : "docker") === true}\n`)
} else if (action === "run") {
	const lane = lanes[Number(number) - 1]
	if (lane === undefined) {
		throw new Error(`There is no lane ${String(number)} in ${event}.`)
	}
	if (lane.needs.has("chrome")) {
		// the browser journeys run against the built app, built once for every file of the lane
		const code = await runCommand(
			{ argv: ["bun", "run", "--cwd", "apps/app", "build"] },
			20 * 60_000,
			(text) => process.stdout.write(text),
		)
		if (code !== 0) {
			throw new Error("The app did not build: no browser journey can run.")
		}
	}
	// only the lane that holds the machine images writes their Docker layers to the cache
	if (lane.items.some((each) => each.id === "workerd:machines")) {
		process.env["CHECKFU_MACHINE_CACHE_WRITE"] = "true"
	}
	const outcomes = await runLane(lane)
	const failed = outcomes.filter((outcome) => outcome.code !== 0)
	const summary = outcomes
		.toSorted((a, b) => b.seconds - a.seconds)
		.map(
			(outcome) =>
				`${outcome.code === 0 ? "ok    " : "FAILED"} ${String(outcome.seconds).padStart(5)}s ${outcome.item.id}`,
		)
		.join("\n")
	process.stdout.write(
		`\nLane ${lane.number}: ${outcomes.length} items, ${failed.length} failed\n${summary}\n`,
	)
	const report = process.env["CHECKFU_LANE_REPORT"]
	if (report !== undefined) {
		mkdirSync(resolve(report, ".."), { recursive: true })
		writeFileSync(
			report,
			`${JSON.stringify(outcomes.map(({ output: _, ...rest }) => ({ id: rest.item.id, code: rest.code, seconds: rest.seconds })))}\n`,
		)
	}
	if (failed.length > 0) {
		process.stderr.write(`Failed items: ${failed.map((outcome) => outcome.item.id).join(", ")}\n`)
		process.exitCode = 1
	}
} else {
	throw new Error("Unknown action.")
}
