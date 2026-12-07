import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { parseArgs } from "node:util"
import * as Schema from "effect/Schema"
import { compare, decodeRun, report } from "./Report.ts"
import type { Run } from "./Report.ts"
import { models } from "./Models.ts"

const root = resolve(import.meta.dirname, "../..")
const { values } = parseArgs({
	options: {
		compare: { type: "string" },
		harness: { type: "string", multiple: true },
		models: { type: "string", default: "cheap" },
		trials: { type: "string", default: "10" },
		"max-sessions": { type: "string", default: "1000" },
		concurrency: { type: "string", default: "4" },
		blank: { type: "boolean", default: false },
		cache: { type: "string", default: join(root, ".scorecard") },
		ledger: { type: "string" },
		"monthly-input-tokens": {
			type: "string",
			default: process.env["SCORECARD_MONTHLY_INPUT_TOKENS"] ?? "150000000",
		},
	},
})

const say = (text: string) => process.stdout.write(`${text}\n`)
const tier = values.models === "best" ? "best" : "cheap"
const harnesses = (values.harness ?? Object.keys(models)).map((harness) => {
	const model = Object.entries(models).find(([name]) => name === harness)?.[1][tier]
	if (model === undefined) {
		throw new Error(`No ${tier} model is set for ${harness}.`)
	}
	return { harness, model }
})
const decodeLedger = Schema.decodeUnknownSync(
	Schema.fromJsonString(Schema.Struct({ month: Schema.String, inputTokens: Schema.Finite })),
)
const month = new Date().toISOString().slice(0, 7)
const ledgerPath = values.ledger ?? join(values.cache, "ledger.json")
const ledger = (() => {
	try {
		const saved = decodeLedger(readFileSync(ledgerPath, "utf8"))
		return saved.month === month ? { ...saved } : { month, inputTokens: 0 }
	} catch {
		return { month, inputTokens: 0 }
	}
})()
const cap = Number(values["monthly-input-tokens"])

const settings = (blank: boolean, out: string) => ({
	harnesses,
	trials: Number(values.trials),
	blank,
	maxSessions: Number(values["max-sessions"]),
	concurrency: Number(values.concurrency),
	out,
})

const runAt = (tree: string, blank: boolean): Run => {
	const out = join(mkdtempSync(join(tmpdir(), "scorecard-")), "results.json")
	const config = join(tmpdir(), `scorecard-${process.pid}-${Date.now()}.json`)
	writeFileSync(config, JSON.stringify(settings(blank, out)))
	const run = spawnSync("bun", ["run", "test:workerd", "test/workerd/Scorecard.workerd.ts"], {
		cwd: join(tree, "apps/api"),
		env: { ...process.env, CHECKFU_SCORECARD: config },
		stdio: "inherit",
	})
	if (!existsSync(out)) {
		throw new Error(`The scorecard run in ${tree} wrote no results (exit ${run.status}).`)
	}
	return decodeRun(readFileSync(out, "utf8"))
}

const revision = (ref: string) =>
	spawnSync("git", ["rev-parse", ref], { cwd: root, encoding: "utf8" }).stdout.trim()

const baseline = (ref: string): Run => {
	const sha = revision(ref)
	const key = createHash("sha256")
		.update(JSON.stringify(settings(false, "")))
		.digest("hex")
		.slice(0, 16)
	const cached = join(values.cache, `${sha}-${key}.json`)
	if (existsSync(cached)) {
		say(`Baseline ${sha.slice(0, 12)} read from the cache.`)
		return decodeRun(readFileSync(cached, "utf8"))
	}
	const tree = mkdtempSync(join(tmpdir(), "scorecard-base-"))
	const step = (command: string, args: ReadonlyArray<string>, cwd = tree) => {
		const done = spawnSync(command, args, { cwd, stdio: "inherit" })
		if (done.status !== 0) {
			throw new Error(`${command} ${args.join(" ")} failed in ${cwd}.`)
		}
	}
	step("git", ["worktree", "add", "--detach", tree, sha], root)
	try {
		step("bun", ["install", "--frozen-lockfile"])
		step("bun", ["run", "build:types"])
		const run = runAt(tree, false)
		mkdirSync(values.cache, { recursive: true })
		if (run.complete) {
			writeFileSync(cached, JSON.stringify(run))
		}
		return run
	} finally {
		spawnSync("git", ["worktree", "remove", "--force", tree], { cwd: root })
		rmSync(tree, { recursive: true, force: true })
	}
}

const spend = (run: Run) => {
	ledger.inputTokens += run.results.reduce((sum, result) => sum + result.inputTokens, 0)
	mkdirSync(values.cache, { recursive: true })
	writeFileSync(ledgerPath, JSON.stringify(ledger))
}

if (ledger.inputTokens >= cap) {
	say(
		`Inconclusive: ${ledger.inputTokens} input tokens already spent this month; the cap is ${cap}.`,
	)
	process.exit(0)
}
const base = values.compare === undefined ? undefined : baseline(values.compare)
if (base !== undefined) {
	spend(base)
}
const head = runAt(root, values.blank)
spend(head)
say(report(base, head))
const verdict = base === undefined ? undefined : compare(base, head)
if (verdict !== undefined) {
	say(verdict.text)
	if (ledger.inputTokens >= cap) {
		say(`The monthly cap of ${cap} input tokens is now reached.`)
	}
	process.exit(verdict.failed ? 1 : 0)
}
