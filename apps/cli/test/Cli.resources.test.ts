import {
	AUTH_EXIT_CODE,
	CONFLICT_EXIT_CODE,
	FAILURE_EXIT_CODE,
	NOT_FOUND_EXIT_CODE,
	RETRY_EXIT_CODE,
	USAGE_EXIT_CODE,
} from "../src/Errors.ts"
import { readFile } from "node:fs/promises"
import { WorkflowToolRefused } from "@checkfu/domain/Automation"
import { AutomationResource, AutomationRunQueued, AutomationRunResource } from "@checkfu/sdk/Api"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import { MAX_ARTIFACT_BODY_BYTES, MAX_INLINE_FILE_BYTES } from "@checkfu/sdk/Schemas"
import { MAX_INPUT_BYTES } from "../src/Input.ts"
import { TEST_API_KEY, makeTestServer } from "./helpers/CliHarness.ts"
import type { CliRunResult } from "./helpers/CliHarness.ts"

const listedIds = (result: CliRunResult): ReadonlyArray<string> =>
	result.exitCode === 0
		? (JSON.parse(result.stdout) as { data: ReadonlyArray<{ id: string }> }).data.map(
				(entry) => entry.id,
			)
		: []

const untilListed = <E, R>(run: Effect.Effect<CliRunResult, E, R>, id: string) =>
	run.pipe(
		Effect.repeat({
			schedule: Schedule.spaced("5 millis"),
			times: 200,
			until: (result) => listedIds(result).includes(id),
		}),
		Effect.map(listedIds),
	)

describe("CLI help, errors, and resource commands", () => {
	it.live("creates a session with complete flags while an empty stdin pipe stays open", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				const created = yield* cli.run(["agents", "create"], {
					stdin: "name: Idle pipe\nmodel: gpt-6.2-sol\n",
				})
				expect(created.exitCode, created.stderr).toBe(0)
				const { id } = JSON.parse(created.stdout) as { id: string }
				const result = yield* cli
					.run(["sessions", "create", "--agent", id, "--transform", "id", "-r"], {
						stdin: Stream.never,
						stdinIsTerminal: false,
					})
					.pipe(Effect.timeout("2 seconds"))
				expect(result.exitCode, result.stderr).toBe(0)
				expect(result.stdout.trim()).toMatch(/^sess/u)
			}),
		),
	)
	it.live("reads the experiment itself when the answer to a saved change has none", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				const created = yield* cli.run(["agents", "create"], {
					stdin: "name: Writer\nmodel: gpt-6.2-sol\n",
				})
				const agent = ["--agent-id", (JSON.parse(created.stdout) as { id: string }).id]
				yield* cli.run(["agents", "update", ...agent, "--target", "draft", "--name", "Candidate"])
				const change = ["agents", "change-experiment", ...agent]
				const idOnly =
					(readStatus: number) =>
					async (next: (request: Request) => Promise<Response>, request: Request) => {
						if (!new URL(request.url).pathname.endsWith("/experiment")) {
							return next(request)
						}
						if (request.method === "GET") {
							return readStatus === 200
								? next(request)
								: Response.json({ error: { message: "No scope" } }, { status: readStatus })
						}
						const { id } = (await (await next(request)).json()) as { id: string }
						return Response.json({ id })
					}

				const planned = yield* cli.run([...change, "--type", "plan", "--share", "10"], {
					interceptFetch: idOnly(200),
				})
				expect(planned.exitCode, planned.stderr).toBe(0)
				expect(planned.stderr).toContain("read afterwards")
				const { id, experiment } = JSON.parse(planned.stdout) as {
					id: string
					experiment: { confirmation: string }
				}
				expect(experiment).toMatchObject({ id, state: "draft" })

				const apply = [...change, "--type", "apply", "--confirmation", experiment.confirmation]
				const applied = yield* cli.run(apply, { interceptFetch: idOnly(403) })
				expect(applied.exitCode, applied.stderr).toBe(0)
				expect(applied.stderr).toContain("The change is saved, but")
				expect(JSON.parse(applied.stdout)).toEqual({ id })

				const read = yield* cli.run(["agents", "experiment", ...agent])
				const running = JSON.parse(read.stdout) as { state: string; confirmation: string }
				expect(running.state).toBe("running")
				const promoted = yield* cli.run([
					...change,
					"--type",
					"promote",
					"--confirmation",
					running.confirmation,
				])
				expect(promoted.stderr).toBe("")
				expect(JSON.parse(promoted.stdout)).toMatchObject({ id, experiment: { state: "promoted" } })
			}),
		),
	)
	it.live("says in help which flags a command needs, whether they fill the path or the body", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				const { stdout } = yield* cli.run(["memory-stores:memories", "update", "--help"])
				expect(stdout).toMatch(/--memory-id ID +Required\./u)
				const task = (yield* cli.run(["coding-tasks", "delegate-task", "--help"])).stdout
				expect(task).toMatch(/--budget-micro-usd INT +Required\./u)
				expect(task).toMatch(/--checkout JSON\|YAML\|@FILE +Branch, commit or pull request/u)
			}),
		),
	)
	const custody = (locked: number, broken?: string) => {
		const cursors: Array<string | undefined> = []
		const pages = new Map([
			[undefined, "signing_keys:"],
			["signing_keys:", "vault:"],
			["vault:", "vault:vlt_25"],
			["vault:vlt_25", null],
		])
		const interceptFetch = async (_next: unknown, request: Request) => {
			const { direction, cursor } = (await request.json()) as Record<string, string | undefined>
			expect(direction).toBe("rotate")
			cursors.push(cursor)
			if (broken !== undefined && cursor === broken) {
				return new Response("", { status: 503 })
			}
			return Response.json({
				type: "custody_rewrap",
				updated: 2,
				skipped: 1,
				locked: cursor === "vault:" ? locked : 0,
				next_cursor: pages.get(cursor) ?? null,
			})
		}
		return { cursors, interceptFetch }
	}
	const rotate = ["custody", "rewrap", "--direction", "rotate"]
	it.live("sweeps every stored secret in one custody rewrap", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				const { cursors, interceptFetch } = custody(0)
				const swept = yield* cli.run(rotate, { interceptFetch })
				expect(swept.exitCode, swept.stderr).toBe(0)
				expect(cursors).toEqual([undefined, "signing_keys:", "vault:", "vault:vlt_25"])
				expect(JSON.parse(swept.stdout)).toEqual({
					type: "custody_rewrap",
					updated: 8,
					skipped: 4,
					locked: 0,
					next_cursor: null,
				})
			}),
		),
	)
	it.live("fails a custody rewrap that leaves a secret locked or stops halfway", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				const locked = yield* cli.run(rotate, custody(3))
				expect(locked.exitCode).toBe(FAILURE_EXIT_CODE)
				expect(JSON.parse(locked.stdout)).toMatchObject({ locked: 3, next_cursor: null })
				expect(locked.stderr).toContain("Do not remove a key")
				const stopped = yield* cli.run(rotate, custody(0, "vault:vlt_25"))
				expect(stopped.exitCode).toBe(RETRY_EXIT_CODE)
				expect(stopped.stderr).toContain("--cursor 'vault:vlt_25'")
				const rest = custody(0)
				yield* cli.run([...rotate, "--cursor", "vault:vlt_25"], rest)
				expect(rest.cursors).toEqual(["vault:vlt_25"])
			}),
		),
	)
	it.live("says that a value has no flag, and the flag it probably belongs to", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				for (const [args, flag] of [
					[["sessions", "retrieve", "sess_1"], "--session-id ID"],
					[["sessions", "retrieve", "sess_1", "--format", "json"], "--session-id ID"],
					[["--format=json", "sessions", "retrieve", "sess_1"], "--session-id ID"],
					[["agents", "update", "agent_1", "--name", "x"], "--agent-id ID"],
					[["sessions:runs", "retrieve", "sess_1", "run_1"], "--session-id ID"],
					[["sessions:runs", "retrieve", "--session-id", "sess_1", "run_1"], "--run-id ID"],
					[["agents", "retrieve", "My agent"], "--agent-id ID"],
				] as const) {
					const bare = yield* cli.run([...args])
					expect(bare.exitCode).toBe(USAGE_EXIT_CODE)
					expect(bare.stderr).toContain("Missing required flag")
					expect(bare.stderr).toContain(`A value has no flag before it. Did you mean ${flag}?`)
				}
				const ownArgument = yield* cli.run(["mcp", "add", "./client.json"])
				expect(ownArgument.stderr).toContain("Missing required flag: --dashboard")
				expect(ownArgument.stderr).not.toContain("Did you mean")
				for (const args of [
					["sessions", "retrieve"],
					["sessions", "retrieve", "--format", "json"],
				]) {
					const missing = yield* cli.run(args)
					expect(missing.stderr).toContain("Missing required flag: --session-id")
					expect(missing.stderr).not.toContain("Did you mean")
				}
			}),
		),
	)
	const unexpected = "ghp_NotForTheLog1234"
	const pem = `-----BEGIN PRIVATE KEY-----\n${unexpected}\n-----END PRIVATE KEY-----`
	const unknownFlag = "does not know a flag that was given"
	it.live.each([
		{ args: ["channels", "add", "slack", unexpected], says: "does not take the last word" },
		{ args: ["login", unexpected], says: "`checkfu login --help`" },
		{ args: ["login", `user:${unexpected}`], says: "`checkfu login --help`" },
		{ args: ["agents", "list", "one", unexpected], says: "does not take the last 2 words" },
		{ args: ["agents", "list", "--limit", unexpected], says: "for flag --limit. Expected" },
		{ args: ["vaults:credentials", "create", unexpected], says: "Did you mean --vault-id ID?" },
		{ args: ["--api-key", unexpected, "agents", "list"], says: "Unrecognized flag: --api-key" },
		{ args: ["--api-key", unexpected, "agents", "list", "--help"], says: undefined },
		{ args: ["agents", "list", pem], says: unknownFlag },
		{ args: ["agents", "create", "--private-key", pem], says: unknownFlag },
		{ args: ["agents", "list", `--${unexpected}`], says: unknownFlag },
		{ args: ["agents", "list", "-pS3CRET"], says: unknownFlag },
		{ args: ["channels", "add", "slack", "--setting", unexpected], says: "Expected: key=value" },
		{
			args: ["channels", "add", "slack", "--setting", `=${unexpected}`],
			says: "Expected: key=value",
		},
		{
			args: ["channels", "add", "slack", `--no-wait=${unexpected}`],
			says: "for flag --wait. Expected",
		},
	])("does not repeat a value it did not expect: $args", ({ args, says }) =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				const refused = yield* cli.run(args)
				if (says !== undefined) {
					expect(refused.exitCode).toBe(USAGE_EXIT_CODE)
					expect(refused.stderr).toContain(says)
				}
				const shown = refused.stderr + refused.stdout + (refused.errorMessage ?? "")
				expect(shown).not.toContain(unexpected)
				expect(shown).not.toContain("BEGIN")
				expect(shown).not.toContain("flag: -S")
			}),
		),
	)
	it.live("still names a mistyped flag or command and suggests the right one", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				for (const [args, shown] of [
					[
						["agents", "list", "--limt", "3"],
						["--limt", "--limit"],
					],
					[["agents", "list", "-x"], ["Unrecognized flag: -x"]],
					[
						["agnets", "list"],
						['"agnets"', "agents"],
					],
					[
						["agnets", "list", "--help"],
						['"agnets"', "agents"],
					],
					[
						["--help", "agnets"],
						['"agnets"', "agents"],
					],
					[
						["agents", "lst", "--limit", "3"],
						['"lst"', "list"],
					],
				] as const) {
					const refused = yield* cli.run([...args])
					expect(refused.exitCode).toBe(USAGE_EXIT_CODE)
					for (const text of shown) {
						expect(refused.stderr).toContain(text)
					}
				}
			}),
		),
	)
	it.live("says that a name is no ID, and which command shows the IDs", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				for (const [args, hint] of [
					[
						["automations", "pause", "--automation-id", "Inbox sweep"],
						"--automation-id takes an ID, not a name. `checkfu automations list` shows the IDs.",
					],
					[
						["sessions:runs", "list", "--session-id", "Morning"],
						"--session-id takes an ID, not a name. `checkfu sessions list` shows the IDs.",
					],
					[
						["coding-tasks", "task-status", "--session-id", "Refactor"],
						"--session-id takes an ID, not a name. `checkfu sessions list` shows the IDs.",
					],
					[
						["history-stores", "retrieve", "--history-store-id", "Notes"],
						"--history-store-id takes an ID, not a name.\n",
					],
				] as const) {
					const named = yield* cli.run([...args])
					expect(named.exitCode, named.stderr).toBe(NOT_FOUND_EXIT_CODE)
					expect(named.stderr).toContain(hint)
				}
				for (const args of [
					["agents", "retrieve", "--agent-id", "agent_gone"],
					["models", "retrieve", "--model-id", "none"],
				]) {
					const gone = yield* cli.run(args)
					expect(gone.exitCode).toBe(NOT_FOUND_EXIT_CODE)
					expect(gone.stderr).not.toContain("takes an ID")
				}
			}),
		),
	)

	it.live("names --from and --to for other names of a time range", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				for (const [args, hint] of [
					[["runs", "list", "--created-after", "2026-01-01"], "Did you mean --from?"],
					[["audit", "export", "--until=2026-01-01"], "Did you mean --to?"],
					[
						["usage", "list", "--since", "2026-01-01", "--until", "2026-01-02"],
						"Did you mean --from and --to?",
					],
				] as const) {
					const refused = yield* cli.run([...args])
					expect(refused.exitCode).toBe(USAGE_EXIT_CODE)
					expect(refused.stderr).toContain(hint)
				}
				const none = yield* cli.run(["agents", "list", "--created-after", "2026-01-01"])
				expect(none.stderr).not.toContain("Did you mean")
			}),
		),
	)

	it.live("says to send a secret on stdin when it is given as a flag, without repeating it", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				const vault = ["vaults:credentials", "create", "--vault-id", "vlt_1"]
				const refused = yield* cli.run([...vault, "--auth", '{"token":"private-value"}'])
				expect(refused.exitCode).toBe(USAGE_EXIT_CODE)
				expect(refused.stderr).toContain("auth can carry a secret: send it on stdin")
				expect(refused.stderr).not.toContain("private-value")
				const unknown = yield* cli.run([...vault, "--colour", "red"])
				expect(unknown.stderr).not.toContain("can carry a secret")
			}),
		),
	)
	it.live("names the nested group that has the command, in errors and in help", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				for (const [args, hint] of [
					[["webhooks", "deliveries"], "Did you mean checkfu webhooks:deliveries?"],
					[["webhooks", "redeliver"], "Did you mean checkfu webhooks:deliveries redeliver?"],
					[["eval-runs", "list"], "Did you mean checkfu eval-sets:runs list?"],
					[["agent", "list"], "Did you mean checkfu agents list?"],
					[["init"], "checkfu apply"],
					[["skills", "list"], "checkfu artifacts create"],
					[["plan"], "Did you mean checkfu apply --dry-run?"],
				] as const) {
					const result = yield* cli.run([...args])
					expect(result.exitCode).toBe(USAGE_EXIT_CODE)
					expect(result.stderr).toContain(hint)
				}
				const unknown = yield* cli.run(["webhooks", "nonsense"])
				expect(unknown.stderr).toContain("Unknown subcommand")
				expect(unknown.stderr).not.toContain("Did you mean")
				expect((yield* cli.run(["webhooks", "--help"])).stdout).toMatch(
					/webhooks:deliveries +Inspect and replay webhook deliveries/u,
				)
				expect((yield* cli.run(["eval-runs", "--help"])).stdout).toMatch(
					/eval-sets:runs +List the runs of one eval set/u,
				)
				expect((yield* cli.run(["files", "--help"])).stdout).toMatch(
					/sessions:workspace +Read, search, write, move, delete and restore/u,
				)
			}),
		),
	)
	it.live("names the command for a verb other tools use, and no other command", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				for (const [args, command] of [
					[["webhooks", "get", "--webhook-id", "webhook_1"], "webhooks retrieve"],
					[["agents", "show"], "agents retrieve"],
					[["agents", "ls"], "agents list"],
					[["agents", "edit"], "agents update"],
					[["agents", "remove"], "agents archive"],
					[["webhooks", "rm"], "webhooks delete"],
					[["vaults:credentials", "add"], "vaults:credentials create"],
				] as const) {
					const { exitCode, stderr } = yield* cli.run([...args])
					expect(exitCode).toBe(USAGE_EXIT_CODE)
					expect(stderr).toContain(`Did you mean checkfu ${command}?`)
					expect(stderr.match(/Did you mean/gu)).toHaveLength(1)
				}
			}),
		),
	)
	it.live("says what to type for a first guess at login, delete and a schedule", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				const schedule = ["automations", "create", "--name", "Morning", "--schedule", "0 9 * * *"]
				for (const [args, hint] of [
					[["login", "https://api.example.com"], "checkfu --base-url URL login?"],
					[["agents", "delete", "--agent-id", "agent_1"], "Did you mean checkfu agents archive?"],
					[["automations", "delete"], "Did you mean checkfu automations archive?"],
					[schedule, "--schedule takes JSON or YAML, inline or from @file, not plain text."],
					[schedule, "checkfu automations create --help shows its shape."],
				] as const) {
					const result = yield* cli.run([...args])
					expect(result.exitCode).toBe(USAGE_EXIT_CODE)
					expect(result.stderr).toContain(hint)
				}
				for (const args of [
					["login", "extra"],
					["models", "delete"],
				]) {
					expect((yield* cli.run(args)).stderr).not.toContain("Did you mean")
				}
			}),
		),
	)
	it.live("names the command that lists Environments when an automation has none", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				const refuse = (message: string) => ({
					interceptFetch: () =>
						Promise.resolve(
							Response.json(
								{
									type: "error",
									error: { type: "invalid_request_error", message },
									request_id: "req_1",
								},
								{ status: 400 },
							),
						),
				})
				const create = ["automations", "create", "--name", "Morning", "--agent", "agent_1"]
				const missing = yield* cli.run(
					create,
					refuse(
						"agent: choose an Environment for this node, or set the automation's default Environment (environment_id).",
					),
				)
				expect(missing.exitCode).toBe(FAILURE_EXIT_CODE)
				expect(missing.stderr).toContain("environments list shows the IDs")
				const other = yield* cli.run(create, refuse("agent: write a prompt for this node."))
				expect(other.stderr).not.toContain("environments list")
			}),
		),
	)
	it.live("points to the list of agents when an agent's name is given for its ID", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				const named = yield* cli.run(["sessions", "create", "--agent", "Helper"])
				expect(named.exitCode).toBe(NOT_FOUND_EXIT_CODE)
				expect(named.stderr).toContain("agents list shows the IDs of your agents.")
				const byId = yield* cli.run(["sessions", "create", "--agent", "agent_nope"])
				expect(byId.stderr).not.toContain("agents list")
				const agent = yield* cli.run([
					"agents",
					"create",
					"--name",
					"Helper",
					"--model",
					"gpt-4o-mini",
				])
				const { id } = JSON.parse(agent.stdout) as { readonly id: string }
				const profile = yield* cli.run([
					"sessions",
					"create",
					"--agent",
					JSON.stringify({ type: "agent", id, profile: "stable" }),
				])
				expect(profile.exitCode).toBe(NOT_FOUND_EXIT_CODE)
				expect(profile.stderr).toContain(`GET /v1/agents/${id}/profiles lists its profiles.`)
				expect(profile.stderr).not.toContain("An agent is named by its ID here")
			}),
		),
	)
	it.live("says where failed runs are when no run has the status failed", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				const list = ["automation-runs", "list"]
				const empty = {
					interceptFetch: () => Promise.resolve(Response.json({ data: [], next_page: null })),
				}
				const failed = yield* cli.run([...list, "--status", "failed"], empty)
				expect(failed.exitCode).toBe(0)
				expect(JSON.parse(failed.stdout)).toEqual({ data: [], next_page: null })
				expect(failed.stderr).toContain("automation-runs list --outcome failed finds it.")
				for (const flags of [[], ["--status", "queued"], ["--outcome", "failed"]]) {
					expect((yield* cli.run([...list, ...flags], empty)).stderr).not.toContain("finds it")
				}
			}),
		),
	)
	it.live("shows a spend budget in dollars beside the answer in a terminal only", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				const create = ["budgets", "create", "--name", "Team", "--hard-limit"]
				const terminal = { stdoutIsTerminal: true }
				expect((yield* cli.run([...create, "5000000"], terminal)).stderr).toContain(
					"Team: $0.00 used of $5.00, warning at $4.00.",
				)
				expect((yield* cli.run([...create, "10"], terminal)).stderr).toContain(
					"used of $0.00001, warning at $0.000008.",
				)
				const json = yield* cli.run(["--format", "json", ...create, "5000000"], terminal)
				expect(JSON.parse(json.stdout)).toMatchObject({ hard_limit: 5_000_000 })
				for (const quiet of [
					json,
					yield* cli.run([...create, "5000000"]),
					yield* cli.run([...create, "5000", "--metric", "total_tokens"], terminal),
				]) {
					expect(quiet.stderr).not.toContain("$")
				}
			}),
		),
	)
	it.live("fails on an unknown command also when help is asked for", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				for (const args of [
					["sessions:files", "--help"],
					["--base-url", "http://127.0.0.1:1", "sessions:files", "list", "-h"],
				]) {
					const result = yield* cli.run(args)
					expect(result.exitCode).toBe(USAGE_EXIT_CODE)
					expect(result.stderr).toContain('Unknown subcommand "sessions:files"')
					expect(result.stderr).toContain("sessions --help lists the commands and groups")
				}
				const nested = yield* cli.run(["agents", "make", "--help"])
				expect(nested.exitCode).toBe(USAGE_EXIT_CODE)
				expect(nested.stderr).toContain('Unknown subcommand "make"')
				for (const args of [
					["--help"],
					["--format", "json", "agents", "--help"],
					["agents", "retrieve", "agent_1", "--help"],
					["run", "--help", "make"],
				]) {
					expect((yield* cli.run(args)).exitCode).toBe(0)
				}
			}),
		),
	)
	it.live("reports one mistake once", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				const wrongCommand = yield* cli.run(["webhooks", "retry", "--webhook-id", "whe_1"])
				expect(wrongCommand.exitCode).toBe(USAGE_EXIT_CODE)
				expect(wrongCommand.stderr).toContain('Unknown subcommand "retry"')
				expect(wrongCommand.stderr).not.toContain("--webhook-id")

				const version = yield* cli.run([
					"agents",
					"update",
					"--agent-id",
					"agent_1",
					"--version",
					"1",
				])
				expect(version.exitCode).toBe(USAGE_EXIT_CODE)
				expect(version.stderr.match(/--current-version/gu)).toHaveLength(1)
			}),
		),
	)
	it.live("takes a true or false query flag with and without a value", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				const sent = (...flags: ReadonlyArray<string>) =>
					Effect.gen(function* () {
						let query: string | null | undefined
						const result = yield* cli.run(["agents", "list", ...flags, "--limit", "1"], {
							interceptFetch: (next, request) => {
								query = new URL(request.url).searchParams.get("include_archived")
								return next(request)
							},
						})
						expect(result.exitCode, result.stderr).toBe(0)
						return query
					})
				expect(yield* sent()).toBeNull()
				expect(yield* sent("--include-archived")).toBe("true")
				expect(yield* sent("--include-archived", "true")).toBe("true")
				expect(yield* sent("--include-archived=false")).toBe("false")
				expect(yield* sent("--include-archived", "false")).toBe("false")
			}),
		),
	)
	it.live("refuses a wrong flag at once while a stdin pipe stays open", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				const url = ["--url", "https://hooks.example.com/checkfu"]
				const types = ["--event-types", '["nonsense"]']
				for (const [args, field] of [
					[["webhooks", "create", ...url, ...types], "event_types[0]"],
					[["webhooks", "create", ...types], "event_types[0]"],
					[["sessions", "create", "--agent", '{"type":"agent"}'], "agent.id"],
					[["sessions:events", "send", "--session-id", "sess_1", "--event", "[1"], "--event[0]"],
				] as const) {
					const result = yield* cli
						.run([...args], { stdin: Stream.never, stdinIsTerminal: false })
						.pipe(Effect.timeout("1500 millis"))
					expect(result.exitCode).toBe(USAGE_EXIT_CODE)
					expect(result.stderr).toContain(field)
					expect(result.stderr).not.toContain("Waiting for")
				}
			}),
		),
	)
	it.live("names the server, where its address came from and what to do when it fails", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				const url = "https://checkfu.example"
				const saved = {
					files: { "/config/config.json": JSON.stringify({ url, api_key: "ck_saved" }) },
				}
				const none = { CHECKFU_CONFIG_DIR: "/config" }
				const key = { ...none, CHECKFU_API_KEY: "ck_wrong" }
				const refuse = async () => {
					throw Object.assign(new TypeError("no"), { code: "ConnectionRefused" })
				}
				const list = ["agents", "list"]
				const cases = [
					[[...list, "--base-url", url], { env: key }, "(from --base-url). Correct the address"],
					[
						list,
						{ env: { ...key, CHECKFU_BASE_URL: url } },
						"(from CHECKFU_BASE_URL). Correct the address",
					],
					[list, { env: none, ...saved }, "(the saved server). Run `"],
					[list, { env: key }, "(the default address, because no server is set). Run `"],
				] as const
				for (const [args, options, expected] of cases) {
					const result = yield* cli.run([...args], { ...options, interceptFetch: refuse })
					expect(result.exitCode).toBe(RETRY_EXIT_CODE)
					expect(result.stderr).toContain("The connection failed with ConnectionRefused")
					expect(result.stderr).toContain(expected)
					expect(result.stderr).not.toMatch(/ck_/u)
				}
				const wrongKey = yield* cli.run(list, { env: { ...key, CHECKFU_BASE_URL: url } })
				expect(wrongKey.exitCode).toBe(AUTH_EXIT_CODE)
				expect(wrongKey.stderr).toContain(
					`The server is ${url} (from CHECKFU_BASE_URL). It refused the key in CHECKFU_API_KEY.`,
				)
				const wrongSaved = yield* cli.run(list, { env: none, ...saved })
				expect(wrongSaved.exitCode).toBe(AUTH_EXIT_CODE)
				expect(wrongSaved.stderr).toContain("It refused the saved key. Run `")
				expect(wrongSaved.stderr).toContain(`--base-url ${url} login`)
				expect(wrongSaved.stderr).not.toContain("ck_saved")
				const doctor = yield* cli.run(["doctor"], { env: none, ...saved })
				expect(doctor.exitCode).toBe(AUTH_EXIT_CODE)
				expect(doctor.stderr).toContain(`--base-url ${url} login`)

				const otherSite = async () => new Response("<html>gone</html>", { status: 404 })
				for (const command of [list, ["doctor"]]) {
					const other = yield* cli.run(command, {
						env: none,
						...saved,
						interceptFetch: otherSite,
					})
					expect(other.stderr).toContain("did not answer like a Checkfu API (HTTP 404).")
					expect(other.stderr).toContain(`The server is ${url} (the saved server). Run `)
				}
			}),
		),
	)
	it.live("answers help and a missing ID at once while a stdin pipe stays open", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				const open = { stdin: Stream.never, stdinIsTerminal: false }
				const help = yield* cli
					.run(["vaults:credentials", "create", "--help"], open)
					.pipe(Effect.timeout("1500 millis"))
				expect(help.exitCode).toBe(0)
				expect(help.stdout).toContain("vaults:credentials create --vault-id ID < body.yaml")
				expect(help.stdout).toContain('{"auth":{"type":"environment_variable","name":"<name>"')
				const missing = yield* cli
					.run(["agents", "update", "--name", "Two"], open)
					.pipe(Effect.timeout("1500 millis"))
				expect(missing.exitCode).toBe(USAGE_EXIT_CODE)
				expect(missing.stderr).toContain("--agent-id")
			}),
		),
	)
	it.live("says that an ID is empty when a shell variable was", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				const empty = yield* cli.run(["agents", "retrieve", "--agent-id", ""])
				expect(empty.exitCode).toBe(USAGE_EXIT_CODE)
				expect(empty.stderr).toContain("Invalid --agent-id: it is empty.")
				const slashed = yield* cli.run(["agents", "retrieve", "--agent-id", "a/b"])
				expect(slashed.stderr).toContain("must be a single non-empty path segment")
			}),
		),
	)
	it.live("names the closest webhook event type before all of them", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				const create = (type: string) =>
					cli.run([
						"webhooks",
						"create",
						"--url",
						"https://hooks.example.com/checkfu",
						"--event-types",
						JSON.stringify([type]),
					])
				const close = yield* create("automation_run.faild")
				expect(close.exitCode).not.toBe(0)
				expect(close.stderr).toContain('Did you mean "automation_run.failed"? Expected "*" | ')
				const bare = yield* cli.run([
					"webhooks",
					"create",
					"--url",
					"https://hooks.example.com/checkfu",
					"--event-types",
					"session.idle",
				])
				expect(bare.exitCode).toBe(USAGE_EXIT_CODE)
				expect(bare.stderr).toContain("--event-types takes a list.")
				expect(bare.stderr).toContain('An entry is wrong too. Expected "*" | ')
				const far = yield* create("nonsense")
				expect(far.stderr).toContain('Expected "*" | ')
				expect(far.stderr).not.toContain("Did you mean")
			}),
		),
	)
	it.live(
		"says what it is waiting for when flags are incomplete and an empty stdin pipe stays open",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeTestServer()
					const result = yield* cli.run(
						["webhooks", "create", "--url", "https://example.com/hook"],
						{
							stdin: Stream.fromEffect(
								Effect.succeed(new Uint8Array()).pipe(Effect.delay("2500 millis")),
							),
							stdinIsTerminal: false,
						},
					)
					expect(result.exitCode).toBe(2)
					expect(result.stderr).toMatch(
						/^Waiting for JSON or YAML on stdin, because the flags are not a complete request\. Invalid webhooks create.*event_types/su,
					)
				}),
			),
	)
	it.live("sends a request that needs no fields when an empty stdin pipe stays open", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				const fork = yield* cli.run(["sessions", "fork", "--session-id", "sess_absent"], {
					stdin: Stream.never,
					stdinIsTerminal: false,
				})
				expect(fork.stderr).toMatch(
					/^Nothing arrived on stdin, so the request goes without it\..*Session sess_absent not found/su,
				)
			}),
		),
	)
	it.live("waits for missing fields and finishes a slow pipe after the first byte", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				const bytes = new TextEncoder()
				const later = (text: string) =>
					Stream.fromEffect(Effect.succeed(bytes.encode(text)).pipe(Effect.delay("250 millis")))
				for (const [flags, stdin] of [
					[[], later("model: gpt-6.2-sol\ndescription: Delayed")],
					[
						["--model", "gpt-6.2-sol"],
						Stream.concat(Stream.make(bytes.encode("description: ")), later("Delayed")),
					],
				] as const) {
					const result = yield* cli.run(["agents", "create", "--name", "Slow", ...flags], { stdin })
					expect(result.exitCode, result.stderr).toBe(0)
					expect(JSON.parse(result.stdout)).toMatchObject({ name: "Slow", description: "Delayed" })
				}
			}),
		),
	)
	it.live("creates and rotates a vault credential from stdin", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				const vault = yield* cli.run(["vaults", "create", "--display-name", "Tools"])
				expect(vault.exitCode).toBe(0)
				const vaultId = (JSON.parse(vault.stdout) as { readonly id: string }).id
				const createHelp = yield* cli.run(["vaults:credentials", "create", "--help"])
				const updateHelp = yield* cli.run(["vaults:credentials", "update", "--help"])
				for (const help of [createHelp, updateHelp]) {
					expect(help.exitCode).toBe(0)
					expect(help.stdout).not.toContain("--auth")
				}

				const token = "fixture-vault-token"
				const created = yield* cli.run(["vaults:credentials", "create", "--vault-id", vaultId], {
					stdin: JSON.stringify({
						auth: {
							type: "static_secret",
							scope: { match: "exact", targets: ["https://tools.example.com/mcp"] },
							send: { type: "header", name: "Authorization", value: "Bearer {token}" },
							token,
						},
					}),
				})
				expect(created.stderr).toBe("")
				expect(created.exitCode).toBe(0)
				expect(created.stdout).not.toContain(token)
				const credentialId = (JSON.parse(created.stdout) as { readonly id: string }).id
				expect(credentialId).toBeTruthy()

				const replacement = "fixture-replacement-token"
				const updated = yield* cli.run(
					["vaults:credentials", "update", "--vault-id", vaultId, "--credential-id", credentialId],
					{ stdin: JSON.stringify({ token: replacement }) },
				)
				expect(updated.stderr).toBe("")
				expect(updated.exitCode).toBe(0)
				expect(updated.stdout).not.toContain(replacement)
				expect(JSON.parse(updated.stdout)).toMatchObject({ id: credentialId })
			}),
		),
	)

	it("renders help without requiring credentials and omits any beta prefix", async () => {
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeTestServer()

					const rootHelp = yield* cli.run(["--help"], { env: {} })
					expect(rootHelp.exitCode).toBe(0)
					expect(rootHelp.stderr).toBe("")
					expect(rootHelp.stdout).toContain("agents")
					expect(rootHelp.stdout).toContain("environments")
					expect(rootHelp.stdout).toContain("sessions")
					expect(rootHelp.stdout).toContain("sessions:events")
					expect(rootHelp.stdout).toMatch(/START HERE:\n +login .*RESOURCES:\n.*EXIT CODES\n/su)
					expect(rootHelp.stdout).not.toContain("Secrets are never written")
					expect(rootHelp.stdout.split("powershell")).toHaveLength(2)
					const agentsHelp = (yield* cli.run(["agents", "--help"], { env: {} })).stdout
					expect(agentsHelp).toMatch(
						/ message +Send one message to an agent and return its answer\n/u,
					)
					expect(agentsHelp).not.toMatch(/accepts flags|--completions/u)
					const messageHelp = yield* cli.run(["agents", "message", "--help"], { env: {} })
					expect(messageHelp.stdout).toContain("A repeat with the same Idempotency-Key")
					expect(rootHelp.stdout).toContain(`${NOT_FOUND_EXIT_CODE}  Resource not found`)
					expect(rootHelp.stdout).toContain("130  Interrupted")
					expect(rootHelp.stdout.toLowerCase()).not.toContain("beta")

					const eventsHelp = yield* cli.run(["sessions:events", "--help"], { env: {} })
					expect(eventsHelp.exitCode).toBe(0)
					expect(eventsHelp.stderr).toBe("")
					expect(eventsHelp.stdout).toContain("send")
					expect(eventsHelp.stdout).toContain("list")
					expect(eventsHelp.stdout).toContain("stream")
					expect(eventsHelp.stdout.toLowerCase()).not.toContain("beta")

					const agentCreateHelp = yield* cli.run(["agents", "create", "--help"], { env: {} })
					expect(agentCreateHelp.exitCode).toBe(0)
					expect(agentCreateHelp.stdout).toContain("@file")
					expect(agentCreateHelp.stdout).toContain("YAML")

					const oneLine = (help: string) => help.replaceAll(/\s+/gu, " ")
					const runHelp = yield* cli.run(["run", "--help"], { env: {} })
					expect(oneLine(runHelp.stdout)).toContain(
						"With --session, the session keeps this model for later turns",
					)
					const logoutHelp = yield* cli.run(["logout", "--help"], { env: {} })
					expect(oneLine(logoutHelp.stdout)).toContain(
						"Revoke a saved browser grant and forget the saved deployment URL and API key",
					)

					const eventsListHelp = yield* cli.run(["sessions:events", "list", "--help"], { env: {} })
					expect(eventsListHelp.exitCode).toBe(0)
					expect(eventsListHelp.stdout).toContain("--page")
					expect(eventsListHelp.stdout).toContain("desc")

					const rootVer = yield* cli.run(["--version"], { env: {} })
					expect(rootVer.exitCode).toBe(0)
					expect(rootVer.stdout.trim()).toMatch(/^checkfu v\d+\.\d+\.\d+/)
					for (const cmd of [
						["agents", "update", "--version"],
						["environments", "update", "--version"],
					]) {
						const ver = yield* cli.run(cmd, { env: {} })
						expect(ver.exitCode).toBe(0)
						expect(ver.stderr).toBe("")
						expect(ver.stdout.trim()).toBe(rootVer.stdout.trim())
					}
					for (const version of [["--version", "3"], ["--version=3"]]) {
						const refused = yield* cli.run(["agents", "update", ...version, "--name", "Desk"], {
							env: {},
						})
						expect(refused.exitCode).toBe(2)
						expect(refused.stdout).toBe("")
						expect(refused.stderr).toContain("such as --current-version")
					}
					const agentUpdateHelp = yield* cli.run(["agents", "update", "--help"], { env: {} })
					expect(agentUpdateHelp.exitCode).toBe(0)
					expect(agentUpdateHelp.stdout).toContain("--current-version")
					for (const command of [
						["agents", "retrieve"],
						["artifacts:versions", "retrieve"],
					]) {
						const help = yield* cli.run([...command, "--help"], { env: {} })
						expect(help.stdout).toContain("--at-version")
						expect(help.stdout).not.toContain("--current-version")
					}
					for (const resource of ["agents", "environments"]) {
						const help = yield* cli.run([resource, "archive", "--help"], { env: {} })
						expect(help.stdout).toContain("--current-version")
						expect(help.stdout).not.toContain("--at-version")
					}
				}),
			),
		)
	})

	it("uses the HTTP status when a proxy does not return an API error envelope", async () => {
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeTestServer()
					for (const [status, exitCode] of [
						[403, AUTH_EXIT_CODE],
						[412, CONFLICT_EXIT_CODE],
						[500, FAILURE_EXIT_CODE],
						[503, RETRY_EXIT_CODE],
					] as const) {
						const result = yield* cli.run(["agents", "retrieve", "--agent-id", "agt_123"], {
							interceptFetch: () => Promise.resolve(new Response("proxy response", { status })),
						})
						expect(result.exitCode, result.stderr).toBe(exitCode)
						expect(result.stdout).toBe("")
					}
				}),
			),
		)
	})

	it("names the base URL when it answers 200 with something that is not a Checkfu answer", async () => {
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeTestServer()
					const result = yield* cli.run(["agents", "list"], {
						interceptFetch: () =>
							Promise.resolve(
								new Response("ok", { status: 200, headers: { "content-type": "text/plain" } }),
							),
					})
					expect(result.exitCode, result.stderr).toBe(FAILURE_EXIT_CODE)
					expect(result.stdout).toBe("")
					expect(result.stderr).toContain(
						"http://localhost:1337 did not answer like a Checkfu API (",
					)
					expect(result.stderr).toContain(
						"Check the URL, including its path, and that this CLI is as new as the deployment.",
					)
				}),
			),
		)
	})

	it("rejects a YAML stream passed to a resource command", async () => {
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeTestServer()
					const result = yield* cli.run(["environments", "create"], {
						stdin: "name: First\n---\nname: Second\n",
					})
					expect(result.exitCode, result.stderr).toBe(USAGE_EXIT_CODE)
					expect(result.stderr).toContain("multiple documents")
					expect(result.stdout).toBe("")
				}),
			),
		)
	})

	it("classifies a supplied idempotency header before Agent and Session event requests", async () => {
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeTestServer()
					const create = ["agents", "create", "--name", "Header test", "--model", "gpt-6.2-sol"]
					const sent: Array<string | null> = []
					const interceptFetch: NonNullable<Parameters<typeof cli.run>[1]>["interceptFetch"] = (
						next,
						request,
					) => {
						sent.push(request.headers.get("idempotency-key"))
						return next(request)
					}
					const valid = yield* cli.run([...create, "--idempotency-key", "agent-header"], {
						interceptFetch,
					})
					expect(valid.exitCode, valid.stderr).toBe(0)
					const { id: agent } = JSON.parse(valid.stdout) as { id: string }
					const environment = yield* cli.run(["environments", "create", "--name", "Header test"])
					expect(environment.exitCode, environment.stderr).toBe(0)
					const { id: environment_id } = JSON.parse(environment.stdout) as { id: string }
					const c = yield* cli.run(["sessions", "create"], {
						stdin: JSON.stringify({ agent, environment_id }),
					})
					expect(c.exitCode, c.stderr).toBe(0)
					const { id: session } = JSON.parse(c.stdout) as { id: string }
					const send = ["sessions:events", "send", "--session-id", session]
					const message = JSON.stringify({
						type: "user.message",
						content: [{ type: "text", text: "Hello" }],
					})
					const saved = yield* cli.run([...send, "--idempotency-key", "event-header"], {
						interceptFetch,
						stdin: message,
					})
					expect(saved.exitCode, saved.stderr).toBe(0)
					expect(sent).toEqual(["agent-header", "event-header"])
					sent.length = 0
					let invalidBodyReads = 0
					const stdin = Stream.fromEffect(
						Effect.sync(() => {
							invalidBodyReads++
							return new TextEncoder().encode(message)
						}),
					)
					for (const args of [create, send]) {
						for (const key of ["個人キー", "", " padded-key ", "unsafe\u0000key"]) {
							const result = yield* cli.run([...args, "--idempotency-key", key], {
								interceptFetch,
								...(args === send ? { stdin } : {}),
							})
							expect(result.exitCode, result.stderr).toBe(USAGE_EXIT_CODE)
							expect(result.stderr).toContain("--idempotency-key")
							if (key !== "") {
								expect(result.stderr).not.toContain(key)
							}
							expect(result.stdout).toBe("")
						}
					}
					expect(invalidBodyReads).toBe(0)
					expect(sent).toEqual([])
					const network = yield* cli.run([...create, "--idempotency-key", "valid-on-wire"], {
						interceptFetch: (_next, request) => {
							sent.push(request.headers.get("idempotency-key"))
							return Promise.reject(new Error("network offline"))
						},
					})
					expect(network.exitCode, network.stderr).toBe(RETRY_EXIT_CODE)
					expect(sent).toEqual(["valid-on-wire"])

					const generated = yield* cli.run(send, {
						stdin: JSON.stringify({ type: "user.interrupt" }),
						interceptFetch,
					})
					const key = /^Idempotency-Key: (\S+)$/mu.exec(generated.stderr)?.[1]
					expect(key).toBeDefined()
					expect(sent.at(-1)).toBe(key)
				}),
			),
		)
	}, 90_000)

	it("writes parse, config, and auth errors strictly to stderr with empty stdout", async () => {
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeTestServer()

					const unknown = yield* cli.run(["unknown-cmd"])
					expect(unknown.exitCode).toBe(USAGE_EXIT_CODE)
					expect(unknown.stdout).toBe("")
					expect(unknown.stderr).toContain("unknown-cmd")

					const missingKey = yield* cli.run(["agents", "retrieve", "--agent-id", "agt_123"], {
						env: {},
					})
					expect(missingKey.exitCode).toBe(USAGE_EXIT_CODE)
					expect(missingKey.stdout).toBe("")
					expect(missingKey.stderr).toContain("CHECKFU_API_KEY")

					const badKey = yield* cli.run(["agents", "retrieve", "--agent-id", "agt_123"], {
						env: { CHECKFU_API_KEY: "wrong-key" },
					})
					expect(badKey.exitCode).toBe(AUTH_EXIT_CODE)
					expect(badKey.stdout).toBe("")
					expect(badKey.stderr).toContain("401 authentication_error")

					const ttyInvalid = yield* cli.run(["agents", "bad\u001b]52;c;evil\u0007cmd"], {
						stderrIsTerminal: true,
					})
					expect(ttyInvalid.exitCode).toBe(USAGE_EXIT_CODE)
					expect(ttyInvalid.stdout).toBe("")
					expect(ttyInvalid.stderr).toContain("ERROR")
					expect(ttyInvalid.stderr).not.toContain(String.raw`\x1b[1m`)
					expect(ttyInvalid.stderr).not.toContain("\u001b")
					expect(ttyInvalid.stderr).not.toContain("\u0007")

					const blankUrl = yield* cli.run([
						"environments",
						"delete",
						"--base-url",
						"",
						"--environment-id",
						"env_123",
					])
					expect(blankUrl.exitCode).toBe(USAGE_EXIT_CODE)
					expect(blankUrl.stdout).toBe("")
					expect(blankUrl.stderr).toContain("API base URL must not be empty")

					for (const badId of [".", "..", "foo/bar"]) {
						const badAgentPath = yield* cli.run(["agents", "retrieve", "--agent-id", badId])
						expect(badAgentPath.exitCode).toBe(USAGE_EXIT_CODE)
						expect(badAgentPath.stdout).toBe("")
						expect(badAgentPath.stderr).toContain("Invalid --agent-id")

						const badSessionPath = yield* cli.run(["sessions", "connect", "--session-id", badId])
						expect(badSessionPath.exitCode).toBe(USAGE_EXIT_CODE)
						expect(badSessionPath.stdout).toBe("")
						expect(badSessionPath.stderr).toContain("Invalid --session-id")
					}
				}),
			),
		)
	})

	it("manages full agent lifecycle via flags, @file, JSON/YAML stdin, and --transform", async () => {
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeTestServer()

					const createdRaw = yield* cli.run(
						[
							"agents",
							"create",
							"--name",
							"Alpha",
							"--model",
							'{"id":"gpt-6.2-sol"}',
							"--system",
							"@prompt.txt",
							"--transform",
							"id",
							"-r",
						],
						{ files: { "prompt.txt": "Be concise." } },
					)
					expect(createdRaw.exitCode).toBe(0)
					expect(createdRaw.stderr).toBe("")
					const agentId = createdRaw.stdout.trim()
					expect(agentId).toMatch(/^agent_/)

					const retrievedYaml = yield* cli.run([
						"--format",
						"yaml",
						"agents",
						"retrieve",
						"--agent-id",
						agentId,
					])
					expect(retrievedYaml.exitCode).toBe(0)
					expect(retrievedYaml.stdout).toContain(`id: ${agentId}`)
					expect(retrievedYaml.stdout).toContain("system: Be concise.")
					expect(retrievedYaml.stdout).toContain("version: 1")

					const updated = yield* cli.run([
						"agents",
						"update",
						"--agent-id",
						agentId,
						"--current-version",
						"1",
						"--name",
						"Alpha v2",
						"--transform",
						"{id,name,version}",
					])
					expect(updated.exitCode).toBe(0)
					expect(JSON.parse(updated.stdout)).toEqual({
						id: agentId,
						name: "Alpha v2",
						version: 2,
					})
					const nested = yield* cli.run(["agents", "list", "--transform", "data.#.{id,name}"])
					expect(nested.exitCode).toBe(0)
					expect(JSON.parse(nested.stdout)).toContainEqual({ id: agentId, name: "Alpha v2" })
					const missing = yield* cli.run(["agents", "list", "--transform", "data.0.missing"])
					expect(missing.exitCode).toBe(0)
					expect(missing.stdout.trim()).toBe("null")
					const missingRaw = yield* cli.run([
						"agents",
						"list",
						"--transform",
						"data.0.missing",
						"-r",
					])
					expect(missingRaw.exitCode).toBe(0)
					expect(missingRaw.stdout.trim()).toBe("")
					for (const [expression, part] of [
						["data.#(name==x).id", "#(name==x)"],
						["data.@reverse", "@reverse"],
						["{a:{id}}", "{id}"],
					] as const) {
						const refused = yield* cli.run(["agents", "list", "--transform", expression])
						expect(refused.exitCode, expression).toBe(2)
						expect(refused.stdout).toBe("")
						expect(refused.stderr).toContain(`--transform does not support '${part}'`)
					}
					expect(
						yield* untilListed(cli.run(["agents", "list", "--name", "alpha V2"]), agentId),
					).toEqual([agentId])
					const missingName = yield* cli.run(["agents", "list", "--name", "another agent"])
					expect(missingName.exitCode).toBe(0)
					expect(listedIds(missingName)).toEqual([])

					const conflict = yield* cli.run([
						"agents",
						"update",
						"--agent-id",
						agentId,
						"--current-version",
						"1",
						"--name",
						"Stale",
					])
					expect(conflict.exitCode).toBe(CONFLICT_EXIT_CODE)
					expect(conflict.stdout).toBe("")
					expect(conflict.stderr).toContain("409")

					const archived = yield* cli.run(["agents", "archive", "--agent-id", agentId])
					expect(archived.exitCode).toBe(0)
					expect(JSON.parse(archived.stdout).archived_at).not.toBeNull()
					expect(
						yield* untilListed(cli.run(["agents", "list", "--include-archived", "true"]), agentId),
					).toContain(agentId)
					const defaultList = yield* cli.run(["agents", "list"])
					expect(defaultList.exitCode).toBe(0)
					expect(listedIds(defaultList)).not.toContain(agentId)

					const fromYaml = yield* cli.run(["agents", "create", "--name", "OverrideName"], {
						stdin: "name: Original\nmodel: claude-sonnet-5-5\ndescription: From YAML\n",
					})
					expect(fromYaml.exitCode).toBe(0)
					const parsed = JSON.parse(fromYaml.stdout) as {
						name: string
						model: { id: string }
						description: string
					}
					expect(parsed.name).toBe("OverrideName")
					expect(parsed.model.id).toBe("claude-sonnet-5-5")
					expect(parsed.description).toBe("From YAML")
				}),
			),
		)
	})

	it("manages full environment lifecycle including config JSON, archive, and delete", async () => {
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeTestServer()

					const created = yield* cli.run([
						"environments",
						"create",
						"--name",
						"dev-box",
						"--config",
						'{"type":"cloud","networking":{"type":"unrestricted"}}',
					])
					expect(created.exitCode).toBe(0)
					const env = JSON.parse(created.stdout) as { id: string; version: number; name: string }
					expect(env.id).toMatch(/^env_/)
					expect(env.name).toBe("dev-box")
					expect(env.version).toBe(1)

					const retrieved = yield* cli.run([
						"environments",
						"retrieve",
						"--environment-id",
						env.id,
						"--base-url",
						"http://localhost:1337/v1",
					])
					expect(retrieved.exitCode).toBe(0)
					expect(JSON.parse(retrieved.stdout).id).toBe(env.id)

					const updated = yield* cli.run([
						"environments",
						"update",
						"--environment-id",
						env.id,
						"--current-version",
						"1",
						"--description",
						"Updated env",
					])
					expect(updated.exitCode).toBe(0)
					expect(JSON.parse(updated.stdout).description).toBe("Updated env")
					expect(
						yield* untilListed(
							cli.run([
								"environments",
								"list",
								"--order",
								"desc",
								"--limit",
								"5",
								"--name",
								"DEV-BOX",
							]),
							env.id,
						),
					).toEqual([env.id])
					const missingName = yield* cli.run(["environments", "list", "--name", "another box"])
					expect(missingName.exitCode).toBe(0)
					expect(listedIds(missingName)).toEqual([])

					const archived = yield* cli.run(["environments", "archive", "--environment-id", env.id])
					expect(archived.exitCode).toBe(0)
					expect(JSON.parse(archived.stdout).archived_at).not.toBeNull()

					const deleted = yield* cli.run(["environments", "delete", "--environment-id", env.id])
					expect(deleted.exitCode).toBe(0)
					expect(JSON.parse(deleted.stdout)).toEqual({
						id: env.id,
						type: "environment_deleted",
					})
				}),
			),
		)
	})

	it.live("runs the documented model-free Automation with a report delivery", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const guide = yield* Effect.promise(() =>
					readFile(new URL("../../docs/concepts/automations.mdx", import.meta.url), "utf8"),
				)
				const [, name, stdin] = /--name "([^"]+)" <<'JSON'\n([\s\S]+?)\nJSON/u.exec(guide) ?? []
				if (name === undefined || stdin === undefined) {
					throw new Error("The first Automation CLI example is missing.")
				}
				const cli = yield* makeTestServer()
				const created = yield* cli.run(
					["automations", "create", "--name", name, "--idempotency-key", "read-report-title"],
					{ stdin },
				)
				expect(created.exitCode, created.stderr).toBe(0)
				const automation = JSON.parse(created.stdout) as { readonly id: string }
				expect(automation).toMatchObject({ agent: null, environment_id: null })
				type ReportDelivery = { readonly title?: string }
				const run = (input: ReportDelivery) =>
					Effect.gen(function* () {
						const queued = yield* cli.run([
							"automations",
							"run-with-input",
							"--automation-id",
							automation.id,
							"--input",
							JSON.stringify(input),
						])
						expect(queued.exitCode, queued.stderr).toBe(0)
						const { id } = JSON.parse(queued.stdout) as { readonly id: string }
						return yield* cli.run(["automation-runs", "retrieve", "--automation-run-id", id]).pipe(
							Effect.map((result) => JSON.parse(result.stdout) as { readonly status?: string }),
							Effect.repeat({
								schedule: Schedule.spaced("5 millis"),
								times: 200,
								until: ({ status }) => status === "succeeded" || status === "skipped",
							}),
						)
					})
				expect(yield* run({ title: "Weekly inventory" })).toMatchObject({
					status: "succeeded",
					session_id: null,
					result: "Weekly inventory",
				})
				expect(yield* run({})).toMatchObject({ status: "skipped", session_id: null })
			}),
		),
	)

	it.live(
		"recovers a failed Automation read through the CLI on its original published version",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const calls: Array<{ name: string; arguments: Schema.JsonObject }> = []
					let reads = 0
					const cli = yield* makeTestServer(undefined, {
						workflowTool: {
							call: ({ request }) =>
								Effect.gen(function* () {
									if (request.target.type !== "mcp") {
										throw new Error("The Automation fixture expects an MCP tool.")
									}
									const { name } = request.target
									calls.push({ name, arguments: request.arguments })
									if (name === "publish_article") {
										return { output: { article_id: "article-42" } }
									}
									reads++
									if (reads === 1) {
										return yield* Effect.fail(
											WorkflowToolRefused.make({
												error_type: "tool_unavailable",
												message: "The article status is temporarily unavailable.",
												unrecoverable: false,
											}),
										)
									}
									return { output: { status: "Published" } }
								}),
						},
					})
					const command = (args: ReadonlyArray<string>, body?: Schema.JsonObject) =>
						cli.run(args, body === undefined ? {} : { stdin: JSON.stringify(body) }).pipe(
							Effect.flatMap((result) => {
								expect(result.exitCode, result.stderr).toBe(0)
								return Schema.decodeEffect(Schema.fromJsonString(Schema.Json))(result.stdout)
							}),
						)
					const readId = Schema.decodeUnknownEffect(Schema.Struct({ id: Schema.String }))
					const vault = yield* readId(
						yield* command(["vaults", "create", "--display-name", "Publishing"]),
					)
					const credential = yield* readId(
						yield* command(["vaults:credentials", "create", "--vault-id", vault.id], {
							display_name: "Publishing tool",
							auth: {
								type: "static_secret",
								scope: { match: "exact", targets: ["https://tools.example.com/mcp"] },
								send: { type: "header", name: "Authorization", value: "Bearer {token}" },
								token: "fixture-publishing-token",
							},
						}),
					)
					const tool = (name: string) => ({
						type: "tool",
						target: { type: "mcp", url: "https://tools.example.com/mcp", name },
						vault_id: vault.id,
						credential_id: credential.id,
					})
					const name = "Publish and verify an article"
					const original = yield* Schema.decodeEffect(Schema.toCodecJson(AutomationResource))(
						yield* command(["automations", "create", "--name", name], {
							start: "publish",
							nodes: {
								publish: {
									...tool("publish_article"),
									arguments: { title: "Original article" },
									then: { out: "verify", error: null },
								},
								verify: {
									...tool("read_article"),
									idempotent: true,
									arguments: { article_id: "{{nodes.publish.output.article_id}}" },
									then: { out: "done", error: null },
								},
								done: {
									type: "end",
									result: "{{nodes.verify.output.status}} by the original workflow",
								},
							},
						}),
					)
					expect(original.revision).toBe(1)
					const automationId = ["--automation-id", original.id]
					const readRun = (id: string) =>
						command(["automation-runs", "retrieve", "--automation-run-id", id]).pipe(
							Effect.flatMap(Schema.decodeEffect(Schema.toCodecJson(AutomationRunResource))),
							Effect.repeat({
								schedule: Schedule.spaced("20 millis"),
								times: 150,
								until: ({ status }) => status !== "queued" && status !== "running",
							}),
						)
					const run = yield* Schema.decodeEffect(Schema.toCodecJson(AutomationRunQueued))(
						yield* command(["automations", "run", ...automationId]),
					)
					const failed = yield* readRun(run.id)
					expect(failed).toMatchObject({
						automation_revision: original.revision,
						status: "failed",
						recoverable_step: { node: "verify", position: 2 },
						steps: [
							{ node: "publish", exit: "out" },
							{ node: "verify", exit: "error" },
						],
					})

					const draft = yield* Schema.decodeUnknownEffect(Schema.Struct({ revision: Schema.Int }))(
						yield* command(["automations", "save-draft", ...automationId], {
							revision: 0,
							base_revision: 1,
							definition: {
								name,
								start: "replacement",
								nodes: { replacement: { type: "end", result: "New published workflow" } },
							},
						}),
					)
					yield* command([
						"automations",
						"publish-draft",
						...automationId,
						"--revision",
						String(draft.revision),
					])
					expect(yield* command(["automations", "retrieve", ...automationId])).toMatchObject({
						revision: 2,
						start: "replacement",
					})

					const recover = command([
						"automation-runs",
						"recover",
						"--automation-run-id",
						run.id,
						"--idempotency-key",
						"recover-article-status",
					]).pipe(Effect.flatMap(Schema.decodeEffect(Schema.toCodecJson(AutomationRunQueued))))
					const receipt = yield* recover
					expect(yield* readRun(receipt.id)).toMatchObject({
						automation_revision: original.revision,
						recovered_from: { run_id: run.id, node: "verify", position: 2 },
						status: "succeeded",
						session_id: null,
						result: "Published by the original workflow",
						steps: [{ node: "verify", exit: "out" }, { node: "done" }],
					})
					expect((yield* recover).id).toBe(receipt.id)
					expect(calls).toEqual([
						{ name: "publish_article", arguments: { title: "Original article" } },
						{ name: "read_article", arguments: { article_id: "article-42" } },
						{ name: "read_article", arguments: { article_id: "article-42" } },
					])
				}),
			),
	)

	it.live("waits for the accepted Automation run by number within a bounded retry", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				const created = yield* cli.run([
					"agents",
					"create",
					"--name",
					"Reader",
					"--model",
					"gpt-4o-mini",
				])
				const agent = JSON.parse(created.stdout) as { readonly id: string }
				const environment = yield* cli.run(["environments", "create", "--name", "Reading room"])
				const workspace = JSON.parse(environment.stdout) as { readonly id: string }
				const automation = yield* cli.run([
					"automations",
					"create",
					"--name",
					"Review reading notes",
					"--agent",
					agent.id,
					"--environment-id",
					workspace.id,
					"--initial-event",
					'{"type":"user.message","content":[{"type":"text","text":"Summarize the reading notes."}]}',
				])
				const { id } = JSON.parse(automation.stdout) as { readonly id: string }
				const queued = yield* cli.run(["automations", "run", "--automation-id", id])
				expect(queued.exitCode).toBe(0)
				const receipt = JSON.parse(queued.stdout) as {
					readonly run: number
					readonly session_id: string
				}
				const command = ["automations:runs", "retrieve", "--automation-id", id, "--run"]
				const pending = () =>
					Response.json(
						{
							type: "error",
							error: { type: "service_unavailable", message: "The run is still starting." },
							request_id: "req_run_starting",
						},
						{ status: 503 },
					)
				const reads: Array<string> = []
				const recovered = yield* cli.run([...command, String(receipt.run)], {
					interceptFetch: (dispatch, request) => {
						reads.push(`${request.method} ${new URL(request.url).pathname}`)
						return reads.length < 3 ? Promise.resolve(pending()) : dispatch(request)
					},
				})
				expect(recovered).toMatchObject({ exitCode: 0, stderr: "" })
				expect(JSON.parse(recovered.stdout)).toMatchObject({
					run: receipt.run,
					automation_name: "Review reading notes",
					session_id: receipt.session_id,
					status: "started",
				})
				expect(reads).toEqual(Array(3).fill(`GET /v1/automations/${id}/runs/${receipt.run}`))

				let missingReads = 0
				const missing = yield* cli.run([...command, String(receipt.run + 1)], {
					interceptFetch: (dispatch, request) => {
						missingReads += 1
						return dispatch(request)
					},
				})
				expect(missing.exitCode).toBe(NOT_FOUND_EXIT_CODE)
				expect(missingReads).toBe(1)

				let stalledReads = 0
				const stalled = yield* cli.run([...command, String(receipt.run)], {
					interceptFetch: () => {
						stalledReads += 1
						return Promise.resolve(pending())
					},
				})
				expect(stalled.exitCode).toBe(RETRY_EXIT_CODE)
				expect(stalledReads).toBe(3)
			}),
		),
	)

	it("manages an automation with the documented flags: create, pause, run, list runs, archive", async () => {
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeTestServer()
					const agent = JSON.parse(
						(yield* cli.run(["agents", "create", "--name", "Reporter", "--model", "gpt-4o-mini"]))
							.stdout,
					) as { id: string }
					const env = JSON.parse(
						(yield* cli.run(["environments", "create", "--name", "Cloud"])).stdout,
					) as { id: string }

					const created = yield* cli.run([
						"automations",
						"create",
						"--name",
						"Morning report",
						"--agent",
						agent.id,
						"--environment-id",
						env.id,
						"--initial-event",
						'{"type":"user.message","content":[{"type":"text","text":"Write the morning report."}]}',
						"--schedule",
						'{"type":"cron","expression":"0 9 * * 1-5","timezone":"America/New_York"}',
					])
					expect(created.stderr).toMatch(/^Idempotency-Key: \S+\n$/u)
					expect(created.exitCode).toBe(0)
					const automation = JSON.parse(created.stdout) as {
						id: string
						status: string
						initial_events: ReadonlyArray<{ content: ReadonlyArray<{ text: string }> }>
						upcoming_runs_at: ReadonlyArray<string>
					}
					expect(automation.id).toMatch(/^auto_/)
					expect(automation.status).toBe("active")
					expect(automation.initial_events[0]?.content[0]?.text).toBe("Write the morning report.")
					expect(automation.upcoming_runs_at).toHaveLength(5)

					const twoEvents = yield* cli.run([
						"automations",
						"create",
						"--name",
						"Two",
						"--agent",
						agent.id,
						"--environment-id",
						env.id,
						"--initial-event",
						'{"type":"user.message","content":[{"type":"text","text":"a"}]}',
						"--initial-event",
						'{"type":"user.message","content":[{"type":"text","text":"b"}]}',
						"--schedule",
						'{"type":"cron","expression":"0 9 * * *","timezone":"UTC"}',
					])
					expect(twoEvents.exitCode).toBe(USAGE_EXIT_CODE)
					expect(twoEvents.stdout).toBe("")

					const id = ["--automation-id", automation.id]
					const paused = yield* cli.run(["automations", "pause", ...id])
					expect(paused.exitCode).toBe(0)
					expect(JSON.parse(paused.stdout).status).toBe("paused")

					const ran = yield* cli.run(["automations", "run", ...id])
					expect(ran.exitCode).toBe(0)
					expect(JSON.parse(ran.stdout)).toMatchObject({
						run: 1,
						status: "queued",
						trigger: { type: "manual" },
					})

					const runs = yield* cli.run(["automations:runs", "list", ...id, "--limit", "5"])
					expect(runs.exitCode).toBe(0)
					expect(JSON.parse(runs.stdout)).toHaveProperty("data")

					const listed = yield* cli.run(["automations", "list", "--limit", "5"])
					expect(listed.exitCode).toBe(0)
					expect(
						(JSON.parse(listed.stdout) as { data: ReadonlyArray<{ id: string }> }).data.map(
							(entry) => entry.id,
						),
					).toContain(automation.id)

					const unpaused = yield* cli.run(["automations", "unpause", ...id])
					expect(JSON.parse(unpaused.stdout).status).toBe("active")
					const renamed = yield* cli.run(["automations", "update", ...id, "--name", "Renamed"], {
						stdin: "{}",
					})
					expect([renamed.exitCode, renamed.stderr]).toEqual([0, ""])
					expect(JSON.parse(renamed.stdout)).toMatchObject({
						name: "Renamed",
						initial_events: [
							{
								type: "user.message",
								content: [{ type: "text", text: "Write the morning report." }],
							},
						],
					})
					const retrieved = yield* cli.run(["automations", "retrieve", ...id])
					expect(JSON.parse(retrieved.stdout).run_count).toBe(1)
					const original = yield* cli.run([
						"automations",
						"retrieve-version",
						...id,
						"--revision",
						"1",
					])
					expect(original.exitCode).toBe(0)
					expect(JSON.parse(original.stdout)).toMatchObject({
						type: "automation_version",
						automation_id: automation.id,
						revision: 1,
						name: "Morning report",
					})
					const archived = yield* cli.run(["automations", "archive", ...id])
					expect(archived.exitCode).toBe(0)
					expect(JSON.parse(archived.stdout).status).toBe("archived")
				}),
			),
		)
	})

	it("reports Session create errors with the original request ID from a single API call", async () => {
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeTestServer()
					const create = [
						"sessions",
						"create",
						"--agent",
						"agt_missing",
						"--environment-id",
						"env_missing",
					]
					const cases = [
						{ message: "Agent agt_missing not found.", id: "req_agent", status: 404 },
						{ message: "Agent agt_missing has no version 7.", id: "req_revision", status: 404 },
						{ message: "Environment env_missing not found.", id: "req_environment", status: 404 },
						{ message: "File file_missing not found.", id: "req_file", status: 404 },
						{ message: "Not Found", id: "req_generic", status: 404 },
						{ message: "Not Found", id: "unsafe id", status: 404 },
						{ message: "HTTP 404", id: undefined, status: 404 },
						{ message: "Service unavailable", id: "req_service", status: 503 },
					]
					for (const { message, id, status } of cases) {
						const traffic: Array<string> = []
						const result = yield* cli.run(create, {
							interceptFetch: (_, request) => {
								traffic.push(request.method + " " + new URL(request.url).pathname)
								return Promise.resolve(
									Response.json(
										{
											type: "error",
											error: {
												type: status === 404 ? "not_found_error" : "service_unavailable",
												message,
											},
											request_id: id,
										},
										{ status },
									),
								)
							},
						})
						expect(result.exitCode, result.stderr).toBe(
							status === 404 ? NOT_FOUND_EXIT_CODE : RETRY_EXIT_CODE,
						)
						expect(result.stdout).toBe("")
						expect(result.stderr).toContain(message)
						if (id?.startsWith("req_")) {
							expect(result.stderr).toContain(`[request_id: ${id}]`)
						} else {
							expect(result.stderr).not.toContain("[request_id:")
						}
						expect(traffic).toEqual(["POST /v1/sessions"])
					}
				}),
			),
		)
	})

	it("manages sessions and diagnoses missing agent vs missing environment on 404", async () => {
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeTestServer()

					const agentId = (yield* cli.run([
						"agents",
						"create",
						"--name",
						"Coder",
						"--model",
						"gpt-6.2-sol",
						"--transform",
						"id",
						"-r",
					])).stdout.trim()
					const envId = (yield* cli.run([
						"environments",
						"create",
						"--name",
						"sandbox",
						"--transform",
						"id",
						"-r",
					])).stdout.trim()

					const badAgent = yield* cli.run([
						"sessions",
						"create",
						"--agent",
						"agt_missing_agent",
						"--environment-id",
						envId,
					])
					expect(badAgent.exitCode).toBe(NOT_FOUND_EXIT_CODE)
					expect(badAgent.stderr).toContain("Agent agt_missing_agent not found.")

					const badEnv = yield* cli.run([
						"sessions",
						"create",
						"--agent",
						agentId,
						"--environment-id",
						"env_missing_env",
					])
					expect(badEnv.exitCode).toBe(NOT_FOUND_EXIT_CODE)
					expect(badEnv.stderr).toContain("Environment env_missing_env not found.")

					for (const badArgs of [
						["sessions", "create", "--agent", "..", "--environment-id", envId],
						["sessions", "create", "--agent", agentId, "--environment-id", ".."],
						["sessions", "create", "--agent", ".", "--environment-id", ".."],
					]) {
						const dotRes = yield* cli.run(badArgs)
						expect(dotRes.exitCode).toBe(NOT_FOUND_EXIT_CODE)
						expect(dotRes.stdout).toBe("")
						expect(dotRes.stderr).toContain("404 not_found_error")
						expect(dotRes.stderr).not.toContain("Unexpected error")
						expect(dotRes.stderr).not.toContain("Invalid path parameter")
					}

					const created = yield* cli.run(
						[
							"sessions",
							"create",
							"--agent",
							`{"type":"agent","id":"${agentId}","version":1}`,
							"--environment-id",
							envId,
							"--title",
							"CLI Session",
						],
						{
							env: { CHECKFU_API_KEY: TEST_API_KEY, CHECKFU_BASE_URL: "http://localhost:1337" },
						},
					)
					expect(created.exitCode).toBe(0)
					const session = JSON.parse(created.stdout) as {
						id: string
						agent: { id: string; version: number }
						environment_id: string
						title: string
						status: string
					}
					expect(session.id).toMatch(/^sess_/)
					expect(session.agent).toMatchObject({ type: "agent", id: agentId, version: 1 })
					expect(session.environment_id).toBe(envId)
					expect(session.title).toBe("CLI Session")
					expect(session.status).toBe("idle")

					const retrieved = yield* cli.run(["sessions", "retrieve", "--session-id", session.id])
					expect(retrieved.exitCode).toBe(0)
					expect(JSON.parse(retrieved.stdout).id).toBe(session.id)
					expect(
						yield* untilListed(cli.run(["sessions", "list", "--agent-id", agentId]), session.id),
					).toContain(session.id)

					const tagged = yield* cli.run([
						"sessions",
						"update",
						"--session-id",
						session.id,
						"--metadata",
						'{"team":"x","a":"1"}',
					])
					expect(tagged.exitCode, tagged.stderr).toBe(0)
					expect(
						yield* untilListed(cli.run(["sessions", "list", "--metadata", "team=x"]), session.id),
					).toEqual([session.id])
					const both = yield* cli.run([
						"sessions",
						"list",
						"--metadata",
						"team=x",
						"--metadata",
						"a=1",
					])
					expect(both.exitCode, both.stderr).toBe(0)
					expect(listedIds(both)).toEqual([session.id])
					const other = yield* cli.run(["sessions", "list", "--metadata", "team=y"])
					expect(other.exitCode, other.stderr).toBe(0)
					expect(listedIds(other)).toEqual([])

					const archived = yield* cli.run(["sessions", "archive", "--session-id", session.id])
					expect(archived.exitCode).toBe(0)
					expect(JSON.parse(archived.stdout).status).toBe("terminated")
				}),
			),
		)
	})

	it("strips trailing newlines from @file model and agent identifiers while preserving free-text whitespace", async () => {
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeTestServer()

					const createdAgent = yield* cli.run(
						[
							"agents",
							"create",
							"--name",
							"FileIdAgent",
							"--model",
							"@model.txt",
							"--system",
							"@prompt.txt",
						],
						{
							files: {
								"model.txt": "gpt-6.2-sol\n",
								"prompt.txt": "  Keep leading and trailing whitespace.\n\n",
							},
						},
					)
					expect(createdAgent.exitCode).toBe(0)
					const agent = JSON.parse(createdAgent.stdout) as {
						id: string
						model: { id: string }
						system: string
					}
					expect(agent.model.id).toBe("gpt-6.2-sol")
					expect(agent.system).toBe("  Keep leading and trailing whitespace.\n\n")

					const envId = (yield* cli.run([
						"environments",
						"create",
						"--name",
						"file-id-env",
						"--transform",
						"id",
						"-r",
					])).stdout.trim()

					const createdSession = yield* cli.run(
						["sessions", "create", "--agent", "@agent-id.txt", "--environment-id", envId],
						{ files: { "agent-id.txt": `${agent.id}\r\n` } },
					)
					expect(createdSession.exitCode).toBe(0)
					const session = JSON.parse(createdSession.stdout) as { agent: { id: string } }
					expect(session.agent.id).toBe(agent.id)

					const quotedModelAgent = yield* cli.run([
						"agents",
						"create",
						"--name",
						"QuotedYamlModel",
						"--model",
						'"id": gpt-6.2-sol',
					])
					expect(quotedModelAgent.exitCode).toBe(0)
					expect((JSON.parse(quotedModelAgent.stdout) as { model: { id: string } }).model.id).toBe(
						"gpt-6.2-sol",
					)

					const quotedModelFileAgent = yield* cli.run(
						["agents", "create", "--name", "QuotedYamlModelFile", "--model", "@model.yaml"],
						{ files: { "model.yaml": "'id': gpt-6.2-sol\n" } },
					)
					expect(quotedModelFileAgent.exitCode).toBe(0)
					expect(
						(JSON.parse(quotedModelFileAgent.stdout) as { model: { id: string } }).model.id,
					).toBe("gpt-6.2-sol")

					const quotedAgentSession = yield* cli.run([
						"sessions",
						"create",
						"--agent",
						`"type": agent\n"id": ${agent.id}`,
						"--environment-id",
						envId,
					])
					expect(quotedAgentSession.exitCode).toBe(0)
					expect(
						(JSON.parse(quotedAgentSession.stdout) as { agent: { id: string } }).agent.id,
					).toBe(agent.id)

					const quotedAgentFileSession = yield* cli.run(
						["sessions", "create", "--agent", "@agent.yaml", "--environment-id", envId],
						{ files: { "agent.yaml": `"type": agent\n"id": ${agent.id}\n` } },
					)
					expect(quotedAgentFileSession.exitCode).toBe(0)
					expect(
						(JSON.parse(quotedAgentFileSession.stdout) as { agent: { id: string } }).agent.id,
					).toBe(agent.id)

					const typoTopLevel = yield* cli.run(["environments", "create"], {
						stdin: "name: typo-env\nconfg:\n  type: cloud\n",
					})
					expect(typoTopLevel.exitCode).toBe(USAGE_EXIT_CODE)
					expect(typoTopLevel.stdout).toBe("")
					expect(typoTopLevel.stderr).toContain("confg")

					const typoNested = yield* cli.run(["environments", "create"], {
						stdin:
							"name: typo-env\nconfig:\n  type: cloud\n  netwroking:\n    type: unrestricted\n",
					})
					expect(typoNested.exitCode).toBe(USAGE_EXIT_CODE)
					expect(typoNested.stdout).toBe("")
					expect(typoNested.stderr).toContain("netwroking")

					const leakedWarnings: Array<string> = []
					const onWarning = (warning: Error) => {
						leakedWarnings.push(warning.message)
					}
					process.on("warning", onWarning)
					try {
						const rejectedYaml = yield* cli.run(["agents", "create"], {
							stdin: "name: !custom_tag Safe\u001b]52;c;evil\u0007Name\nmodel: gpt-6.2-sol\n",
						})
						expect(rejectedYaml.exitCode).toBe(USAGE_EXIT_CODE)
						expect(leakedWarnings).toEqual([])
						expect(rejectedYaml.stderr).toContain("Invalid JSON or YAML for stdin")
						expect(rejectedYaml.stderr).toContain("TAG_RESOLVE_FAILED")
						expect(rejectedYaml.stderr).not.toContain("\u001b")
						expect(rejectedYaml.stderr).not.toContain("\u0007")
					} finally {
						process.off("warning", onWarning)
					}

					const redirectedUpdate = yield* cli.run(
						[
							"agents",
							"update",
							"--agent-id",
							agent.id,
							"--current-version",
							"1",
							"--name",
							"ShouldNotSucceed",
						],
						{
							interceptFetch: async (_next, _request) =>
								new Response(null, {
									status: 302,
									headers: { location: `/v1/agents/${agent.id}` },
								}),
						},
					)
					expect(redirectedUpdate.exitCode).toBe(1)
					expect(redirectedUpdate.stdout).toBe("")
					expect(redirectedUpdate.stderr).toContain("302")

					const fileChunk64k = new TextEncoder().encode("x".repeat(64 * 1024))
					let fileChunksPulled = 0
					const hugeVirtualFile = Stream.unfold(0, (n) =>
						Effect.sync(() => {
							fileChunksPulled++
							return [fileChunk64k, n + 1] as const
						}),
					)
					const hugeFileAgent = yield* cli.run(
						[
							"agents",
							"create",
							"--name",
							"TooBig",
							"--model",
							"gpt-6.2-sol",
							"--system",
							"@huge.txt",
						],
						{ files: { "huge.txt": hugeVirtualFile } },
					)
					expect(hugeFileAgent.exitCode).toBe(USAGE_EXIT_CODE)
					expect(hugeFileAgent.stdout).toBe("")
					expect(hugeFileAgent.stderr).toContain("exceeds 2097152 byte limit")
					expect(fileChunksPulled).toBeLessThanOrEqual(35)
				}),
			),
		)
	})

	it("rejects invalid UTF-8 in @file and stdin inputs before issuing API requests", async () => {
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeTestServer()
					const encoder = new TextEncoder()

					let fileRequests = 0
					const badFileRes = yield* cli.run(
						[
							"agents",
							"create",
							"--name",
							"BadUtf8File",
							"--model",
							"gpt-6.2-sol",
							"--system",
							"@bad-utf8.txt",
						],
						{
							files: {
								"bad-utf8.txt": Stream.make(new Uint8Array([0x68, 0x69, 0xff, 0x21])),
							},
							interceptFetch: async (next, request) => {
								fileRequests += 1
								return next(request)
							},
						},
					)
					expect(badFileRes.exitCode).toBe(USAGE_EXIT_CODE)
					expect(badFileRes.stdout).toBe("")
					expect(badFileRes.stderr).toContain("bad-utf8.txt")
					expect(badFileRes.stderr).toContain("not valid UTF-8")
					expect(fileRequests).toBe(0)

					let stdinRequests = 0
					const badJsonStdinBytes = new Uint8Array([
						...encoder.encode('{"name":"Bad'),
						0xff,
						...encoder.encode('Name","model":"gpt-6.2-sol"}'),
					])
					const badStdinRes = yield* cli.run(["agents", "create"], {
						stdin: Stream.make(badJsonStdinBytes),
						interceptFetch: async (next, request) => {
							stdinRequests += 1
							return next(request)
						},
					})
					expect(badStdinRes.exitCode).toBe(USAGE_EXIT_CODE)
					expect(badStdinRes.stdout).toBe("")
					expect(badStdinRes.stderr).toContain("stdin")
					expect(badStdinRes.stderr).toContain("not valid UTF-8")
					expect(stdinRequests).toBe(0)

					const utf8PromptBytes = encoder.encode("Be concise: café 🚀")
					const validFileRes = yield* cli.run(
						[
							"agents",
							"create",
							"--name",
							"ValidUtf8File",
							"--model",
							"gpt-6.2-sol",
							"--system",
							"@utf8.txt",
						],
						{
							files: {
								"utf8.txt": Stream.fromIterable([
									utf8PromptBytes.slice(0, 16),
									utf8PromptBytes.slice(16),
								]),
							},
						},
					)
					expect(validFileRes.exitCode).toBe(0)
					expect((JSON.parse(validFileRes.stdout) as { system: string }).system).toBe(
						"Be concise: café 🚀",
					)
				}),
			),
		)
	})

	it("reads an artifact upload from stdin up to the API's limit and keeps other commands at 2 MiB", async () => {
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeTestServer()
					const megabyte = "x".repeat(MAX_INLINE_FILE_BYTES)
					const upload = JSON.stringify({
						name: "Two files",
						files: [
							{ path: "a.txt", content: megabyte },
							{ path: "b.txt", content: megabyte },
						],
					})
					expect(upload.length).toBeGreaterThan(MAX_INPUT_BYTES)
					const created = yield* cli.run(["artifacts", "create"], { stdin: upload })
					expect(created.stderr).toBe("")
					expect(created.exitCode).toBe(0)
					const artifact = JSON.parse(created.stdout) as { id: string; total_bytes: number }
					expect(artifact.total_bytes).toBe(2 * MAX_INLINE_FILE_BYTES)

					const added = yield* cli.run(
						["artifacts:versions", "create", "--artifact-id", artifact.id],
						{ stdin: JSON.stringify({ version: 1, files: JSON.parse(upload).files }) },
					)
					expect(added.exitCode).toBe(0)
					expect((JSON.parse(added.stdout) as { version: number }).version).toBe(2)
					expect(
						yield* untilListed(
							cli.run(["artifacts", "list", "--order", "desc", "--limit", "5"]),
							artifact.id,
						),
					).toEqual([artifact.id])

					let requests = 0
					const tooLarge = yield* cli.run(["agents", "create"], {
						stdin: JSON.stringify({
							name: "Big",
							model: "gpt-6.2-sol",
							system: "x".repeat(3 * 1024 * 1024),
						}),
						interceptFetch: async (next, request) => {
							requests += 1
							return next(request)
						},
					})
					expect(tooLarge.exitCode).toBe(USAGE_EXIT_CODE)
					expect(tooLarge.stdout).toBe("")
					expect(tooLarge.stderr).toContain(`stdin payload exceeds ${MAX_INPUT_BYTES} byte limit`)
					expect(requests).toBe(0)
				}),
			),
		)
	})

	it("reads one artifact file, an array of files, or a whole body from stdin", async () => {
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeTestServer()
					type Artifact = {
						id: string
						name: string
						version: number
						files: Array<{ path: string }>
					}

					const single = yield* cli.run(["artifacts", "create", "--name", "Report"], {
						stdin: JSON.stringify({ path: "a.txt", content: "a" }),
					})
					expect(single.stderr).toBe("")
					expect(single.exitCode).toBe(0)
					const artifact = JSON.parse(single.stdout) as Artifact
					expect(artifact.name).toBe("Report")
					expect(artifact.files.map((file) => file.path)).toEqual(["a.txt"])

					const singleYaml = yield* cli.run(
						[
							"artifacts:versions",
							"create",
							"--artifact-id",
							artifact.id,
							"--current-version",
							"1",
						],
						{ stdin: "path: b.txt\ncontent: b\n" },
					)
					expect(singleYaml.exitCode).toBe(0)
					expect(
						(JSON.parse(singleYaml.stdout) as Artifact).files.map((file) => file.path),
					).toEqual(["b.txt"])

					const array = yield* cli.run(["artifacts", "create", "--name", "Pair"], {
						stdin: JSON.stringify([
							{ path: "a.txt", content: "a" },
							{ path: "b.txt", content: "b" },
						]),
					})
					expect(array.exitCode).toBe(0)
					expect((JSON.parse(array.stdout) as Artifact).files.map((file) => file.path)).toEqual([
						"a.txt",
						"b.txt",
					])

					const whole = yield* cli.run(["artifacts", "create"], {
						stdin: JSON.stringify({ name: "Whole", files: [{ path: "c.txt", content: "c" }] }),
					})
					expect(whole.exitCode).toBe(0)
					expect((JSON.parse(whole.stdout) as Artifact).name).toBe("Whole")

					const wholeVersion = yield* cli.run(
						["artifacts:versions", "create", "--artifact-id", artifact.id],
						{ stdin: JSON.stringify({ version: 2, files: [{ path: "d.txt", content: "d" }] }) },
					)
					expect(wholeVersion.exitCode).toBe(0)
					expect((JSON.parse(wholeVersion.stdout) as Artifact).version).toBe(3)

					let requests = 0
					const countRequests = async (
						next: (request: Request) => Promise<Response>,
						request: Request,
					) => {
						requests += 1
						return next(request)
					}
					const scalar = yield* cli.run(["artifacts", "create", "--name", "Scalar"], {
						stdin: "just text\n",
						interceptFetch: countRequests,
					})
					expect(scalar.exitCode).toBe(USAGE_EXIT_CODE)
					expect(scalar.stdout).toBe("")
					expect(scalar.stderr).toContain(
						"Expected stdin to be { files: [...] }, an array, or a single item object.",
					)

					const mixed = yield* cli.run(["artifacts", "create"], {
						stdin: JSON.stringify({ name: "Mixed", path: "a.txt", content: "a" }),
						interceptFetch: countRequests,
					})
					expect(mixed.exitCode).toBe(USAGE_EXIT_CODE)
					expect(mixed.stdout).toBe("")
					expect(mixed.stderr).toContain("Invalid artifacts create payload")

					const badItem = yield* cli.run(["artifacts", "create", "--name", "Bad"], {
						stdin: JSON.stringify({ type: "user.message", content: "a" }),
						interceptFetch: countRequests,
					})
					expect(badItem.exitCode).toBe(USAGE_EXIT_CODE)
					expect(badItem.stdout).toBe("")
					expect(badItem.stderr).toContain("Invalid artifacts create payload")
					const plain = yield* cli.run([
						"artifacts",
						"create",
						"--name",
						"Report",
						"--file",
						"a.txt",
					])
					expect(plain.exitCode).toBe(USAGE_EXIT_CODE)
					expect(plain.stderr).toContain(
						"--file takes JSON or YAML, inline or from @file, not plain text.",
					)
					const unversioned = yield* cli.run([
						"artifacts:versions",
						"create",
						"--artifact-id",
						"art_1",
						"--file",
						'{"path":"a.txt","content":"new"}',
					])
					expect(unversioned.exitCode).toBe(USAGE_EXIT_CODE)
					expect(unversioned.stderr).toContain(
						'Missing field "version".\n"version" is --current-version.',
					)
					expect(requests).toBe(0)
				}),
			),
		)
	})

	it("says how to write a flag that takes a list when it gets one entry", async () => {
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeTestServer()
					const create = (flag: string, value: string) =>
						cli.run(["sessions", "create", "--agent", "agnt_1", flag, value])
					for (const [value, list] of [
						["vlt_1", '["vlt_1"]'],
						["vlt_1, vlt_2", '["vlt_1","vlt_2"]'],
					] as const) {
						const bare = yield* create("--vault-ids", value)
						expect(bare.exitCode).toBe(USAGE_EXIT_CODE)
						expect(bare.stderr).toContain(
							`--vault-ids takes a list. Write it as --vault-ids '${list}'.`,
						)
						expect((yield* create("--vault-ids", list)).stderr).not.toContain("takes a list")
					}
					const object = yield* create(
						"--mcp-server-credentials",
						'{"mcp_server_name":"docs","credential_id":"cred_1"}',
					)
					expect(object.exitCode).toBe(USAGE_EXIT_CODE)
					expect(object.stderr).toContain(
						"--mcp-server-credentials takes a list. Put the value in square brackets: [ ... ].",
					)
					const members = yield* cli.run([
						"history-stores",
						"set",
						"--history-store-id",
						"sess_1",
						"--name",
						"Orders",
						"--actor",
						"user_42",
						"--members",
						"agent_1",
					])
					expect(members.exitCode).toBe(USAGE_EXIT_CODE)
					expect(members.stderr).toContain(
						`--members takes a list of objects. Write it like --members '[{"type":"session","id":"<id>"}]'.`,
					)
					const other = yield* create("--metadata", "docs")
					expect(other.stderr).toContain("Expected object\n  at metadata")
				}),
			),
		)
	})

	it("reads a --file @path up to the artifact input bound and keeps other commands at 2 MiB", async () => {
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeTestServer()
					const record = JSON.stringify({
						path: "newlines.txt",
						content: "\n".repeat(MAX_INLINE_FILE_BYTES),
					})
					expect(record.length).toBeGreaterThan(MAX_INPUT_BYTES)

					const created = yield* cli.run(
						["artifacts", "create", "--name", "Newlines", "--file", "@big.json"],
						{ files: { "big.json": record } },
					)
					expect(created.stderr).toBe("")
					expect(created.exitCode).toBe(0)
					expect((JSON.parse(created.stdout) as { total_bytes: number }).total_bytes).toBe(
						MAX_INLINE_FILE_BYTES,
					)

					let requests = 0
					const event = JSON.stringify({
						type: "user.message",
						content: [{ type: "text", text: "x".repeat(3 * 1024 * 1024) }],
					})
					const tooLarge = yield* cli.run(
						["sessions:events", "send", "--session-id", "sess_1", "--event", "@big.json"],
						{
							files: { "big.json": event },
							interceptFetch: async (next, request) => {
								requests += 1
								return next(request)
							},
						},
					)
					expect(tooLarge.exitCode).toBe(USAGE_EXIT_CODE)
					expect(tooLarge.stdout).toBe("")
					expect(tooLarge.stderr).toContain(
						`File "big.json" exceeds ${MAX_INPUT_BYTES} byte limit.`,
					)
					expect(requests).toBe(0)
				}),
			),
		)
	})

	it("counts every --file @path of one request against a single artifact input budget", async () => {
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeTestServer()
					const small = yield* cli.run(
						["artifacts", "create", "--name", "Pair", "--file", "@a.json", "--file", "@b.json"],
						{
							files: {
								"a.json": JSON.stringify({ path: "a.txt", content: "a" }),
								"b.json": JSON.stringify({ path: "b.txt", content: "b" }),
							},
						},
					)
					expect(small.stderr).toBe("")
					expect(small.exitCode).toBe(0)

					const half = JSON.stringify({
						path: "half.txt",
						content: "x".repeat(MAX_ARTIFACT_BODY_BYTES / 2),
					})
					expect(half.length).toBeLessThan(MAX_ARTIFACT_BODY_BYTES)
					let requests = 0
					const read: Array<string> = []
					const tooLarge = yield* cli.run(
						["artifacts", "create", "--name", "Big", "--file", "@a.json", "--file", "@b.json"],
						{
							files: { "a.json": half, "b.json": half },
							onRead: (filePath) => read.push(filePath),
							interceptFetch: async (next, request) => {
								requests += 1
								return next(request)
							},
						},
					)
					expect(tooLarge.exitCode).toBe(USAGE_EXIT_CODE)
					expect(tooLarge.stderr).toContain(
						`File "b.json" exceeds ${MAX_ARTIFACT_BODY_BYTES} byte limit`,
					)
					expect(read).toEqual(["a.json"])
					expect(requests).toBe(0)
				}),
			),
		)
	})

	it("refuses artifacts:versions file without --file before sending a request", async () => {
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeTestServer()
					let requests = 0
					const missing = yield* cli.run(
						["artifacts:versions", "file", "--artifact-id", "art_1", "--at-version", "1"],
						{
							interceptFetch: async (next, request) => {
								requests += 1
								return next(request)
							},
						},
					)
					expect(missing.exitCode).toBe(USAGE_EXIT_CODE)
					expect(missing.stdout).toBe("")
					expect(missing.stderr).toContain("--file")
					expect(requests).toBe(0)
				}),
			),
		)
	})
})

it.live("preserves the entire contents of a memory imported from a UTF-8 file", () =>
	Effect.scoped(
		Effect.gen(function* () {
			const cli = yield* makeTestServer()
			const store = yield* cli.run(["memory-stores", "create", "--name", "Notes"])
			expect(store.exitCode, store.stderr).toBe(0)
			const { id } = JSON.parse(store.stdout) as { id: string }
			const content = "\uFEFFnotes\r\n"
			const created = yield* cli.run(
				[
					"memory-stores:memories",
					"create",
					"--memory-store-id",
					id,
					"--path",
					"/notes.md",
					"--content",
					"@notes.md",
				],
				{ files: { "notes.md": content } },
			)
			expect(created.exitCode, created.stderr).toBe(0)
			expect(JSON.parse(created.stdout)).toMatchObject({
				content,
				content_size_bytes: Buffer.byteLength(content),
			})
		}),
	),
)
