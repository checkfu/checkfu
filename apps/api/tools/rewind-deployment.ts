#!/usr/bin/env bun
/**
 * Takes a deployment's objects back to a moment, and forward again (KIR-287). Run from a checkout,
 * as the person who deploys:
 *
 *   CLOUDFLARE_ACCOUNT_ID=<account> REWIND_URL=<the rewind worker's address> CHECKFU_API_KEY=<root key> \
 *     bun apps/api/tools/rewind-deployment.ts <moment | check | back | forward> --stage <stage> [...]
 *
 *   moment                       prints the moment now, in ms, and writes nothing
 *   quiet                        lists sessions and runs that are going (needs API_URL); exits 1 if any
 *   check --at <ms>              reads every object, writes nothing
 *   back --at <ms> --run <name>  sets every object back; the way back is written to the bucket first
 *   forward --run <name>         takes the objects of that run forward again
 *     --leave A,B                classes left as they are, named (counted and said)
 *     --leave-unexplained        leave (and say) objects of the named classes that no session explains
 *     --leave-newer              leave (and say) objects made after the moment: they cannot be taken back to it
 *     --hold-while "<command>"   (back only) after the objects are set back, keep every one awake with read-only calls
 *                                until the command ends: an object that sleeps is restarted by the code now live,
 *                                which migrates it again. Use it for the command that deploys the older code.
 *     --restart                  end each object after it is set back (not before deploying older code)
 *
 * The key is read from the environment and never printed.
 */
import { spawn, spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import { RewindRequest } from "../src/Recovery/RewindCall.ts"
import type { RewindAnswer } from "../src/Recovery/RewindCall.ts"
import { rewindBack, rewindCheck, rewindForward } from "../src/Recovery/RewindDeploy.ts"
import type { RewindPorts, RewindTarget } from "../src/Recovery/RewindDeploy.ts"
import { busyOf, namespacesOf, targetsOf } from "../src/Recovery/RewindStage.ts"

const args = process.argv.slice(2)
const command = args[0]
const flag = (name: string) => {
	const at = args.indexOf(`--${name}`)
	return at < 0 ? undefined : args[at + 1]
}
const need = (name: string) => {
	const value = process.env[name]
	if (value === undefined || value === "") {
		throw new Error(`${name} is not set.`)
	}
	return value
}

const cf = (parts: ReadonlyArray<string>, input?: string) => {
	const done = spawnSync("cf", [...parts], { encoding: "utf8", input, maxBuffer: 64 * 1024 * 1024 })
	if (done.status !== 0) {
		throw new Error(`cf ${parts.slice(0, 3).join(" ")} failed: ${done.stderr.slice(0, 300)}`)
	}
	return done.stdout
}
const json = (parts: ReadonlyArray<string>) => {
	const parsed = JSON.parse(cf(parts)) as unknown
	return (
		Array.isArray(parsed) ? parsed : ((parsed as { result?: unknown }).result ?? parsed)
	) as ReadonlyArray<Record<string, string>>
}

const everyPage = async (path: string, query: string) => {
	const base = need("API_URL")
	const all: Array<{ id: string; status: string }> = []
	let page: string | null = null
	do {
		const got: Response = await fetch(
			`${base}${path}?limit=100${query}${page === null ? "" : `&page=${page}`}`,
			{
				headers: {
					authorization: `Bearer ${need("CHECKFU_API_KEY")}`,
					"user-agent": "rewind-deployment/1",
				},
			},
		)
		if (!got.ok) throw new Error(`${path} answered ${got.status}.`)
		const body = (await got.json()) as {
			data: Array<{ id: string; status: string }>
			next_page?: string | null
		}
		all.push(...body.data)
		page = body.next_page ?? null
	} while (page !== null)
	return all
}

const stage = flag("stage")
if (command === "quiet") {
	const sessions = await everyPage("/v1/sessions", "")
	const runs = (
		await Promise.all(
			["queued", "running", "started", "waiting"].map((status) =>
				everyPage("/v1/automation_runs", `&status=${status}`),
			),
		)
	).flat()
	const busy = busyOf(sessions, runs)
	for (const line of [...busy.going, ...busy.waiting]) console.log(line)
	console.log(busy.going.length === 0 ? "quiet" : `not quiet: ${busy.going.length} going`)
	process.exit(busy.going.length === 0 ? 0 : 1)
}
if (command === "moment") {
	console.log(Date.now())
	process.exit(0)
}
if (stage === undefined || !["check", "back", "forward"].includes(command ?? "")) {
	console.error(
		"usage: rewind-deployment.ts <moment | check | back | forward> --stage <stage> [--at <ms>] [--run <name>] [--leave A,B] [--restart]",
	)
	process.exit(2)
}

const url = need("REWIND_URL")
const key = need("CHECKFU_API_KEY")
const bucket = (() => {
	const raw = JSON.parse(cf(["r2", "buckets", "list"])) as
		| { readonly buckets?: ReadonlyArray<{ readonly name: string }> }
		| ReadonlyArray<{ readonly name: string }>
	const buckets = Array.isArray(raw)
		? raw
		: ((raw as { buckets?: ReadonlyArray<{ name: string }> }).buckets ?? [])
	const ours = buckets.filter((one) => one.name.includes(`-artifactbucket-${stage}-`))
	if (ours.length !== 1) {
		throw new Error(`Expected one artifact bucket for stage ${stage}, found ${ours.length}.`)
	}
	return (ours[0] as { name: string }).name
})()

const listAll = (): ReadonlyArray<RewindTarget> => {
	const spaces: Array<Record<string, string>> = []
	for (let page = 1; ; page++) {
		const got = json([
			"durable-objects",
			"namespaces",
			"list",
			"--page",
			String(page),
			"--per-page",
			"100",
		])
		spaces.push(...got)
		if (got.length < 100) break
	}
	return namespacesOf(spaces as never, stage).flatMap((space) => {
		const ids: Array<{ id: string }> = []
		let cursor: string | undefined
		do {
			const raw = JSON.parse(
				cf([
					"durable-objects",
					"namespaces",
					"objects",
					"list",
					"--id",
					space.id,
					"--limit",
					"1000",
					...(cursor ? ["--cursor", cursor] : []),
				]),
			) as
				| { result?: ReadonlyArray<{ id: string }>; result_info?: { cursor?: string } }
				| ReadonlyArray<{ id: string }>
			const wrapped = raw as {
				result?: ReadonlyArray<{ id: string }>
				result_info?: { cursor?: string }
			}
			const items: ReadonlyArray<{ id: string }> = Array.isArray(raw)
				? (raw as ReadonlyArray<{ id: string }>)
				: (wrapped.result ?? [])
			ids.push(...items)
			cursor = Array.isArray(raw) ? undefined : wrapped.result_info?.cursor
			if (items.length === 0) break
		} while (cursor)
		return targetsOf(space, ids)
	})
}

const sessionNames = async () => {
	const base = need("API_URL")
	const names: Array<string> = []
	let page: string | null = null
	do {
		const got: Response = await fetch(
			`${base}/v1/sessions?limit=100&include_archived=true${page === null ? "" : `&page=${page}`}`,
			{ headers: { authorization: `Bearer ${key}`, "user-agent": "rewind-deployment/1" } },
		)
		if (!got.ok) throw new Error(`/v1/sessions answered ${got.status}.`)
		const body = (await got.json()) as { data: Array<{ id: string }>; next_page?: string | null }
		names.push(...body.data.map((one) => one.id))
		page = body.next_page ?? null
	} while (page !== null)
	return names
}

const ports: RewindPorts<Error> = {
	names: () => Effect.tryPromise({ try: sessionNames, catch: (e) => e as Error }),
	list: () => Effect.try({ try: listAll, catch: (e) => e as Error }),
	ask: (request) =>
		Effect.tryPromise({
			try: async () => {
				const sent = await fetch(url, {
					method: "POST",
					headers: {
						authorization: `Bearer ${key}`,
						"content-type": "application/json",
						"user-agent": "rewind-deployment/1",
					},
					body: JSON.stringify(request satisfies typeof RewindRequest.Type),
				})
				if (!sent.ok) throw new Error(`The rewind worker answered ${sent.status}.`)
				return (await sent.json()) as ReadonlyArray<RewindAnswer>
			},
			catch: (e) => e as Error,
		}),
	note: (name, text) =>
		Effect.try({
			try: () => {
				const dir = mkdtempSync(join(tmpdir(), "rewind-"))
				try {
					const file = join(dir, "note.json")
					writeFileSync(file, text, { mode: 0o600 })
					cf(["r2", "objects", "put", name, "--bucket-name", bucket, "--file", file])
				} finally {
					rmSync(dir, { recursive: true, force: true })
				}
			},
			catch: (e) => e as Error,
		}),
	read: (name) =>
		Effect.try({
			try: () => cf(["r2", "objects", "get", name, "--bucket-name", bucket, "--text"]),
			catch: (e) => e as Error,
		}),
	say: (line) => Effect.sync(() => console.log(line)),
}

const leave =
	flag("leave")
		?.split(",")
		.filter((one) => one !== "") ?? []
const restart = args.includes("--restart")
const leaveUnexplained = args.includes("--leave-unexplained")
const leaveNewer = args.includes("--leave-newer")
const run = flag("run")
const at = Number(flag("at"))

const program: Effect.Effect<object, unknown> =
	command === "check"
		? rewindCheck(at, ports, { leave, leaveUnexplained, leaveNewer })
		: command === "back"
			? rewindBack(run ?? "", at, ports, { leave, restart, leaveUnexplained, leaveNewer })
			: rewindForward(run ?? "", ports, { restart })

if (
	(command !== "forward" && !Number.isFinite(at)) ||
	(command !== "check" && (run === undefined || run === ""))
) {
	console.error("--at <ms> is needed for check and back, and --run <name> for back and forward.")
	process.exit(2)
}
const result = await Effect.runPromiseExit(program)
if (result._tag === "Success") {
	console.log(JSON.stringify(result.value))
	const failed = (result.value as { failed?: ReadonlyArray<unknown> }).failed
	const holdWhile = flag("hold-while")
	if (
		command === "back" &&
		holdWhile !== undefined &&
		(failed === undefined || failed.length === 0)
	) {
		// the same objects, asked where they stand: reads only, every few seconds, until the command ends
		const targets = JSON.parse(
			cf(["r2", "objects", "get", `rewind/${run}/undo.json`, "--bucket-name", bucket, "--text"]),
		) as {
			objects: ReadonlyArray<{ class: string; id: string; name?: string }>
		}
		const child = spawn("bash", ["-c", holdWhile], { stdio: "inherit" })
		let over = false
		const ended = new Promise<number>((resolve) =>
			child.on("exit", (code) => ((over = true), resolve(code ?? 1))),
		)
		const ping = async () => {
			for (let i = 0; i < targets.objects.length; i += 50) {
				await Effect.runPromise(
					ports.ask({
						phase: "marks",
						at: Date.now() - 2000,
						targets: targets.objects.slice(i, i + 50).map((one) => ({ ...one })),
					}),
				).catch(() => undefined)
			}
		}
		while (!over) {
			await ping()
			await Promise.race([ended, new Promise((resolve) => setTimeout(resolve, 3000))])
		}
		const code = await ended
		console.log(JSON.stringify({ held: true, command_exit: code }))
		process.exit(code)
	}
	process.exit(failed !== undefined && failed.length > 0 ? 1 : 0)
}
console.log(JSON.stringify({ stopped: String(result.cause) }).slice(0, 600))
process.exit(1)
