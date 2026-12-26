import type { RunnerWorkItem, RunnerWorkResult } from "@checkfu/sdk/Schemas"
import { describe, expect, it } from "@effect/vitest"
import { spawn } from "node:child_process"
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs"
import { homedir, tmpdir } from "node:os"
import { dirname, join } from "node:path"
import * as Clock from "effect/Clock"
import * as Deferred from "effect/Deferred"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Base64 from "effect/encoding/Base64"
import * as TestClock from "effect/testing/TestClock"
import * as Fiber from "effect/Fiber"
import { httpFailure, networkFailure } from "../src/Errors.ts"
import type { CliFailure } from "../src/Errors.ts"
import { MachineFailed } from "../src/SelfHosted/Machines.ts"
import type { MachineCommand, Machines, Ran } from "../src/SelfHosted/Machines.ts"
import { INLINE_WORK_BYTES, STOPPED, serve } from "../src/SelfHosted/Serve.ts"
import type { Heartbeat, WorkClient } from "../src/SelfHosted/Work.ts"
import { makeSigintController } from "../src/Signals.ts"
import { makeTestServer } from "./helpers/CliHarness.ts"
import { cliProcessEnv, PINNED_BUN_FLAGS } from "./helpers/ProcessEnv.ts"

const utf8 = new TextEncoder()

const item = (id: string, op: RunnerWorkItem["op"], extra: Partial<RunnerWorkItem> = {}) =>
	({
		id,
		session_id: "sesn_1",
		op,
		argv: [],
		cwd: null,
		env: {},
		stdin_base64: null,
		stdin_file: null,
		...extra,
	}) satisfies RunnerWorkItem

const ran = (stdout: Uint8Array | string, exitCode = 0): Ran => ({
	exitCode,
	stdout: typeof stdout === "string" ? utf8.encode(stdout) : stdout,
	stderr: new Uint8Array(),
})

const fakes = (options: {
	readonly batches: ReadonlyArray<ReadonlyArray<RunnerWorkItem> | CliFailure>
	readonly exec?: (command: MachineCommand) => Effect.Effect<Ran, MachineFailed>
	readonly beat?: (leased: ReadonlyArray<string>) => Heartbeat
	readonly inputs?: Readonly<Record<string, Uint8Array>>
}) => {
	const reports: Array<{ readonly id: string; readonly result: RunnerWorkResult }> = []
	const uploads: Array<{ readonly id: string; readonly size: number }> = []
	const calls: Array<string> = []
	const beats: Array<ReadonlyArray<string>> = []
	const stops: Array<ReadonlyArray<string>> = []
	let removedAll = 0
	let batch = 0
	const work: WorkClient = {
		lease: () => {
			const next = options.batches[batch++]
			if (next === undefined) {
				return Effect.as(Effect.sleep("20 millis"), [])
			}
			return Array.isArray(next) ? Effect.succeed(next) : Effect.fail(next as CliFailure)
		},
		heartbeat: (leased, stopping) =>
			Effect.sync(() => {
				if (stopping) {
					stops.push(leased)
					return { cancel: [], expired: [] }
				}
				beats.push(leased)
				return options.beat?.(leased) ?? { cancel: [], expired: [] }
			}),
		report: (id, result) => Effect.sync(() => void reports.push({ id, result })),
		input: (id) => Effect.succeed(options.inputs?.[id] ?? new Uint8Array()),
		output: (id, stdout) =>
			Effect.sync(() => {
				uploads.push({ id, size: stdout.byteLength })
				return `file_${id}`
			}),
	}
	const machines: Machines = {
		start: (session) =>
			Effect.sync(() => {
				calls.push(`start ${session}`)
				return ran("")
			}),
		exec: (session, command) =>
			Effect.suspend(() => {
				calls.push(`exec ${session} ${command.argv.join(" ")}`)
				return options.exec?.(command) ?? Effect.succeed(ran(command.stdin ?? ""))
			}),
		remove: (session) =>
			Effect.sync(() => {
				calls.push(`remove ${session}`)
				return ran("")
			}),
		removeAll: Effect.sync(() => void removedAll++),
	}
	return {
		work,
		machines,
		reports,
		uploads,
		calls,
		beats,
		stops,
		removedAll: () => removedAll,
	}
}

const run = (
	fake: ReturnType<typeof fakes>,
	stop: Effect.Effect<void>,
	heartbeatEvery: Duration.Input = "1 hour",
) =>
	serve({
		work: fake.work,
		machines: fake.machines,
		capacity: 4,
		heartbeatEvery,
		retryAfter: "5 millis",
		stop,
		log: () => Effect.void,
	})

const until = (check: () => boolean) =>
	Effect.gen(function* () {
		while (!check()) {
			yield* Effect.sleep("5 millis")
		}
	}).pipe(Effect.timeout("5 seconds"), Effect.orDie)

describe("checkfu runner", () => {
	it.effect("interrupts all jobs before waiting for slow shutdown reports", () =>
		Effect.gen(function* () {
			const jobs = Array.from({ length: 10 }, (_, i) =>
				item("work_" + i, "exec", { session_id: "sesn_" + i }),
			)
			let interrupted = 0
			const fake = fakes({
				batches: [jobs],
				exec: () =>
					Effect.sleep("72 seconds").pipe(
						Effect.as(ran("late")),
						Effect.onInterrupt(() =>
							Effect.sync(() => {
								interrupted++
							}),
						),
					),
			})
			const stop = yield* Deferred.make<void>()
			const serving = yield* Effect.forkChild(
				serve({
					work: {
						...fake.work,
						report: (id, result) =>
							Effect.andThen(Effect.sleep("8 seconds"), fake.work.report(id, result)),
					},
					machines: fake.machines,
					capacity: jobs.length,
					stop: Deferred.await(stop),
					retryAfter: "5 millis",
					heartbeatEvery: "1 hour",
					log: () => Effect.void,
				}),
			)
			yield* TestClock.adjust("1 second")
			expect(fake.calls).toHaveLength(jobs.length)
			yield* Deferred.succeed(stop, undefined)
			yield* TestClock.adjust("1 second")
			expect(interrupted).toBe(jobs.length)
			expect(fake.stops).toEqual([jobs.map(({ id }) => id)])
			expect(fake.reports).toHaveLength(0)
			yield* TestClock.adjust("61 seconds")
			yield* Fiber.join(serving)
			expect(fake.removedAll()).toBe(1)
			expect(fake.reports).toHaveLength(jobs.length)
			expect(fake.reports).toEqual(
				expect.arrayContaining(jobs.map(({ id }) => ({ id, result: { error: STOPPED } }))),
			)
			yield* TestClock.adjust("30 seconds")
			expect(fake.reports).toHaveLength(jobs.length)
		}),
	)

	it.effect("says when work that does not end leaves no place for other sessions", () =>
		Effect.gen(function* () {
			const logged: Array<string> = []
			const fake = fakes({
				batches: [[item("work_1", "exec", { session_id: "sesn_1" })]],
				exec: () => Effect.never,
			})
			const serving = yield* Effect.forkChild(
				serve({
					work: fake.work,
					machines: fake.machines,
					capacity: 1,
					stop: Effect.sleep("30 seconds"),
					retryAfter: "5 millis",
					heartbeatEvery: "1 hour",
					log: (line) => Effect.sync(() => void logged.push(line)),
				}),
			)
			yield* TestClock.adjust("9 seconds")
			expect(logged).toEqual([])
			yield* TestClock.adjust("2 seconds")
			expect(logged).toEqual([expect.stringContaining("no free place for 10s (--capacity 1)")])
			yield* TestClock.adjust("30 seconds")
			yield* Fiber.join(serving)
			expect(logged).toHaveLength(1)
		}),
	)

	it.effect("reports a timeout when machine removal stalls", () =>
		Effect.gen(function* () {
			const fake = fakes({ batches: [] })
			const machines = { ...fake.machines, removeAll: Effect.never }
			const serving = yield* Effect.forkChild(
				Effect.flip(run({ ...fake, machines }, Effect.sleep("1 second"))),
			)
			yield* TestClock.adjust("62 seconds")
			expect((yield* Fiber.join(serving)).message).toContain("timed out")
		}),
	)

	it.effect("removes its machines when Checkfu cannot be told of the stop", () =>
		Effect.gen(function* () {
			const fake = fakes({ batches: [] })
			const work = { ...fake.work, heartbeat: () => Effect.never }
			const serving = yield* Effect.forkChild(run({ ...fake, work }, Effect.sleep("1 second")))
			yield* TestClock.adjust("4 seconds")
			yield* Fiber.join(serving)
			expect(fake.removedAll()).toBe(1)
		}),
	)

	it.effect("waits for work without sending empty heartbeats", () =>
		Effect.gen(function* () {
			const fake = fakes({ batches: [] })
			const serving = yield* Effect.forkChild(run(fake, Effect.sleep("55 millis"), "10 millis"))
			yield* TestClock.adjust("60 millis")
			yield* Fiber.join(serving)
			expect(fake.beats).toEqual([])
		}),
	)
	it.effect("retries the same result after a transient failure without repeating the command", () =>
		Effect.gen(function* () {
			const fake = fakes({ batches: [[item("work_once", "exec", { argv: ["echo", "ok"] })]] })
			const attempts: Array<{ readonly id: string; readonly result: RunnerWorkResult }> = []
			const work: WorkClient = {
				...fake.work,
				report: (id, result) =>
					Effect.suspend(() => {
						attempts.push({ id, result })
						return attempts.length === 1
							? Effect.fail(httpFailure(503, "try again"))
							: fake.work.report(id, result)
					}),
			}
			const serving = yield* Effect.forkChild(run({ ...fake, work }, Effect.sleep("50 millis")))
			yield* TestClock.adjust("60 millis")
			yield* Fiber.join(serving)
			expect(fake.calls).toEqual(["exec sesn_1 echo ok"])
			expect(fake.reports).toHaveLength(1)
			expect(attempts).toEqual([fake.reports[0], fake.reports[0]])
		}),
	)
	it.effect(
		"reports a finished command once a connection that was cut for 20 seconds is back",
		() =>
			Effect.gen(function* () {
				const fake = fakes({ batches: [[item("work_cut", "exec", { argv: ["echo", "ok"] })]] })
				const work: WorkClient = {
					...fake.work,
					report: (id, result) =>
						Effect.flatMap(Clock.currentTimeMillis, (now) =>
							now < 20_000 ? Effect.fail(networkFailure("cut")) : fake.work.report(id, result),
						),
				}
				const serving = yield* Effect.forkChild(
					serve({
						work,
						machines: fake.machines,
						capacity: 4,
						heartbeatEvery: "10 seconds",
						retryAfter: "2 seconds",
						stop: Effect.sleep("30 seconds"),
						log: () => Effect.void,
					}),
				)
				yield* TestClock.adjust("31 seconds")
				yield* Fiber.join(serving)
				expect(fake.calls).toEqual(["exec sesn_1 echo ok"])
				expect(fake.reports).toEqual([
					{ id: "work_cut", result: { exit_code: 0, stdout: "", stderr: "" } },
				])
			}),
	)
	it.effect("stops reporting work Checkfu no longer waits for, and ends in time when stopped", () =>
		Effect.gen(function* () {
			const attempts: Array<string> = []
			const fake = fakes({
				batches: [[item("work_old", "exec"), item("work_new", "exec")]],
				beat: () => ({ cancel: [], expired: ["work_old"] }),
			})
			const work: WorkClient = {
				...fake.work,
				report: (id) =>
					Effect.suspend(() => {
						attempts.push(id)
						return Effect.fail(networkFailure("cut"))
					}),
			}
			const stop = yield* Deferred.make<void>()
			const serving = yield* Effect.forkChild(
				serve({
					work,
					machines: fake.machines,
					capacity: 4,
					heartbeatEvery: "10 seconds",
					retryAfter: "2 seconds",
					stop: Deferred.await(stop),
					log: () => Effect.void,
				}),
			)
			yield* TestClock.adjust("11 seconds")
			attempts.length = 0
			yield* TestClock.adjust("20 seconds")
			expect(new Set(attempts)).toEqual(new Set(["work_new"]))
			yield* Deferred.succeed(stop, undefined)
			yield* TestClock.adjust("11 seconds")
			yield* Fiber.join(serving)
			expect(fake.removedAll()).toBe(1)
		}),
	)
	it.effect("backs off failed polls and resets the delay after a successful lease", () =>
		Effect.gen(function* () {
			const error = httpFailure(503, "unavailable")
			const fake = fakes({ batches: [error, error, [], error] })
			const times: Array<number> = []
			const work: WorkClient = {
				...fake.work,
				lease: (capacity, wait) =>
					Effect.gen(function* () {
						times.push(yield* Clock.currentTimeMillis)
						return yield* fake.work.lease(capacity, wait)
					}),
			}
			const serving = yield* Effect.forkChild(run({ ...fake, work }, Effect.sleep("21 millis")))
			yield* TestClock.adjust("25 millis")
			yield* Fiber.join(serving)
			expect(times).toEqual([0, 5, 15, 15, 20])
		}),
	)
	it.live("leases work, runs it on the session's machine and reports each result", () =>
		Effect.gen(function* () {
			const big = new Uint8Array(INLINE_WORK_BYTES + 1).fill(97)
			const fake = fakes({
				batches: [
					[
						item("work_start", "start"),
						item("work_echo", "exec", {
							argv: ["cat"],
							stdin_base64: Base64.encode(utf8.encode("hello")),
						}),
					],
					[
						item("work_big", "exec", { argv: ["cat"], stdin_file: "file_in" }),
						item("work_remove", "remove"),
					],
				],
				inputs: { work_big: big },
			})
			const stop = yield* Deferred.make<void>()
			const serving = yield* Effect.forkChild(run(fake, Deferred.await(stop)))
			yield* until(() => fake.reports.length === 4)
			yield* Deferred.succeed(stop, undefined)
			yield* Fiber.join(serving)
			const byId = Object.fromEntries(fake.reports.map(({ id, result }) => [id, result]))
			expect(byId).toEqual({
				work_start: { exit_code: 0, stdout: "", stderr: "" },
				work_echo: { exit_code: 0, stdout: "hello", stderr: "" },
				work_big: { exit_code: 0, stdout_file: "file_work_big", stderr: "" },
				work_remove: { exit_code: 0, stdout: "", stderr: "" },
			})
			expect(fake.uploads).toEqual([{ id: "work_big", size: big.byteLength }])
			expect(fake.calls).toContain("exec sesn_1 cat")
			expect(fake.removedAll()).toBe(1)
		}),
	)

	it.live("heartbeats its leases and stops work Checkfu no longer waits for", () =>
		Effect.gen(function* () {
			let interrupted = false
			const fake = fakes({
				batches: [[item("work_hang", "exec", { argv: ["sleep", "100"] })]],
				exec: () => Effect.onInterrupt(Effect.never, () => Effect.sync(() => (interrupted = true))),
				beat: (leased) => ({
					cancel: leased.includes("work_hang") ? ["work_hang"] : [],
					expired: [],
				}),
			})
			const stop = yield* Deferred.make<void>()
			const serving = yield* Effect.forkChild(run(fake, Deferred.await(stop), "10 millis"))
			yield* until(() => interrupted)
			expect(fake.beats.some((leased) => leased.includes("work_hang"))).toBe(true)
			const sent = fake.beats.length
			yield* Effect.sleep("30 millis")
			expect(fake.beats).toHaveLength(sent)
			yield* Deferred.succeed(stop, undefined)
			yield* Fiber.join(serving)
			expect(fake.reports).toEqual([])
		}),
	)

	it.live(
		"says when Checkfu gave up on work it had not heard about, as after a suspended machine",
		() =>
			Effect.gen(function* () {
				const logged: Array<string> = []
				const fake = fakes({
					batches: [[item("work_1", "exec"), item("work_2", "exec")]],
					exec: () => Effect.never,
					beat: (leased) => ({ cancel: [], expired: leased }),
				})
				const stop = yield* Deferred.make<void>()
				const serving = yield* Effect.forkChild(
					serve({
						work: fake.work,
						machines: fake.machines,
						capacity: 4,
						heartbeatEvery: "10 millis",
						retryAfter: "5 millis",
						stop: Deferred.await(stop),
						log: (line) => Effect.sync(() => void logged.push(line)),
					}),
				)
				yield* until(() => logged.length > 0)
				yield* Deferred.succeed(stop, undefined)
				yield* Fiber.join(serving)
				expect(logged).toEqual([
					"Checkfu no longer waits for 2 commands of this runner: it had not heard from the runner in time, or was restarted itself. The runner stops them.",
				])
			}),
	)

	it.live("names the session whose command its machine could not run", () =>
		Effect.gen(function* () {
			const logged: Array<string> = []
			const error = "Docker does not answer."
			const fake = fakes({
				batches: [[item("work_1", "exec")]],
				exec: () => Effect.fail(new MachineFailed({ message: error })),
			})
			yield* serve({
				work: fake.work,
				machines: fake.machines,
				capacity: 4,
				heartbeatEvery: "1 hour",
				retryAfter: "5 millis",
				stop: Effect.sleep("100 millis"),
				log: (line) => Effect.sync(() => void logged.push(line)),
			})
			expect(fake.reports).toEqual([{ id: "work_1", result: { error } }])
			expect(logged).toEqual([`Could not run a command of session sesn_1: ${error}`])
		}),
	)

	it.live("on Ctrl-C fails in-flight work and removes the runner's machines", () =>
		Effect.gen(function* () {
			const fake = fakes({
				batches: [[item("work_slow", "exec", { argv: ["sleep", "100"] })]],
				exec: () => Effect.never,
			})
			const stop = yield* Deferred.make<void>()
			const serving = yield* Effect.forkChild(run(fake, Deferred.await(stop)))
			yield* until(() => fake.calls.length === 1)
			yield* Deferred.succeed(stop, undefined)
			yield* Deferred.succeed(stop, undefined)
			yield* Fiber.join(serving)
			expect(fake.reports).toEqual([{ id: "work_slow", result: { error: STOPPED } }])
			expect(fake.removedAll()).toBe(1)
		}),
	)

	it.live("exits on a refused runner key and still removes its machines", () =>
		Effect.gen(function* () {
			const fake = fakes({
				batches: [httpFailure(401, "Invalid runner key for this environment.")],
			})
			const failed = yield* Effect.flip(run(fake, Effect.never))
			expect(failed.message).toContain("Invalid runner key")
			expect(fake.removedAll()).toBe(1)
		}),
	)

	it.live("says what to do when its key was replaced while it ran", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				let leases = 0
				const outcome = yield* cli.run(
					["runner", "--environment", "env_1", "--image", "sandbox:test", "--runner-id", "r1"],
					{
						env: { CHECKFU_RUNNER_KEY: "ckr_old", CHECKFU_BASE_URL: "http://localhost:1337" },
						sigintController: makeSigintController(),
						spawn: () => ({ exitCode: 0, stdout: "" }),
						interceptFetch: async () => {
							leases += 1
							return leases === 1
								? Response.json({ type: "work_lease", items: [] })
								: Response.json(
										{
											type: "error",
											error: {
												type: "authentication_error",
												message: "Invalid runner key for this environment.",
											},
											request_id: "req_1",
										},
										{ status: 401 },
									)
						},
					},
				)
				expect(outcome.exitCode).toBe(6)
				expect(outcome.stderr).toContain("Invalid runner key for this environment.")
				expect(outcome.stderr).toContain(
					"The key was replaced or revoked, or belongs to another environment. Export the current one as CHECKFU_RUNNER_KEY and start the runner again.",
				)
			}),
		),
	)

	it.live("sends the key only as a bearer token and never prints it", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const key = "ckr_secret_value_never_printed"
				const sigint = makeSigintController()
				const authorizations = new Set<string>()
				const results: Array<unknown> = []
				const docker: Array<string> = []
				let leases = 0
				const cli = yield* makeTestServer()
				const outcome = yield* cli.run(
					["runner", "--environment", "env_1", "--image", "sandbox:test", "--runner-id", "r1"],
					{
						env: { CHECKFU_RUNNER_KEY: key, CHECKFU_BASE_URL: "http://localhost:1337" },
						sigintController: sigint,
						spawn: (args) => {
							docker.push(args[0] ?? "")
							return args[0] === "inspect"
								? {
										exitCode: 1,
										stderr: `Error response from daemon: No such container: ${args.at(-1)}`,
									}
								: { exitCode: 0, stdout: "hi" }
						},
						interceptFetch: async (_next, request) => {
							authorizations.add(request.headers.get("authorization") ?? "")
							const path = new URL(request.url).pathname
							if (path.endsWith("/work/lease")) {
								leases += 1
								const items = leases === 1 ? [item("work_1", "exec", { argv: ["echo", "hi"] })] : []
								if (leases > 1) {
									await new Promise((resolve) => {
										setTimeout(resolve, 20)
									})
								}
								return Response.json({ type: "work_lease", items })
							}
							if (path.endsWith("/work/work_1/result")) {
								results.push(await request.json())
								setTimeout(() => {
									sigint.handleSigint()
									sigint.handleSigint()
								}, 0)
								return Response.json({
									type: "work_result",
									item_id: "work_1",
									result: { exit_code: 0, stdout: "hi", stderr: "" },
								})
							}
							return Response.json({ type: "work_heartbeat", cancel: [], expired: [] })
						},
					},
				)
				expect(outcome.exitCode, outcome.stderr).toBe(0)
				expect(results).toEqual([{ runner_id: "r1", exit_code: 0, stdout: "hi", stderr: "" }])
				expect([...authorizations]).toEqual([`Bearer ${key}`])
				expect(docker).toEqual([
					"inspect",
					"rm",
					"network",
					"network",
					"run",
					"ps",
					"inspect",
					"exec",
					"ps",
					"rm",
					"rm",
					"network",
					"network",
				])
				expect(outcome.stdout + outcome.stderr).not.toContain(key)
				expect(outcome.stderr).toContain("Runner r1 is serving environment env_1")
			}),
		),
	)

	it.live(
		"assigns unique per-session proxy tokens when starting containers for multiple sessions",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const sigint = makeSigintController()
					const dockerRunArgs: Array<ReadonlyArray<string>> = []
					let leases = 0
					let reported = 0
					const cli = yield* makeTestServer()
					const outcome = yield* cli.run(
						["runner", "--environment", "env_1", "--image", "sandbox:test", "--runner-id", "r1"],
						{
							env: {
								CHECKFU_RUNNER_KEY: "ckr_test_key",
								CHECKFU_BASE_URL: "http://localhost:1337",
							},
							sigintController: sigint,
							spawn: (args) => {
								if (args[0] === "run" && args.some((arg) => arg.startsWith("checkfu.session="))) {
									dockerRunArgs.push(args)
								}
								return args[0] === "inspect"
									? {
											exitCode: 1,
											stderr: `Error response from daemon: No such container: ${args.at(-1)}`,
										}
									: { exitCode: 0, stdout: "" }
							},
							interceptFetch: async (_next, request) => {
								const path = new URL(request.url).pathname
								if (path.endsWith("/work/lease")) {
									leases += 1
									const items =
										leases === 1
											? [
													item("work_a", "start", { session_id: "sesn_a" }),
													item("work_b", "start", { session_id: "sesn_b" }),
												]
											: []
									if (leases > 1) {
										await new Promise((resolve) => {
											setTimeout(resolve, 20)
										})
									}
									return Response.json({ type: "work_lease", items })
								}
								if (path.includes("/result")) {
									reported += 1
									if (reported === 2) {
										setTimeout(() => {
											sigint.handleSigint()
											sigint.handleSigint()
										}, 0)
									}
									return Response.json({
										type: "work_result",
										item_id: reported === 1 ? "work_a" : "work_b",
										result: { exit_code: 0, stdout: "", stderr: "" },
									})
								}
								return Response.json({ type: "work_heartbeat", cancel: [], expired: [] })
							},
						},
					)
					expect(outcome.exitCode, outcome.stderr).toBe(0)
					expect(dockerRunArgs).toHaveLength(2)
					const proxyUrls = dockerRunArgs.map((args) => {
						const envArg = args.find((arg) => arg.startsWith("HTTP_PROXY="))
						expect(envArg).toBeDefined()
						return new URL(envArg!.slice("HTTP_PROXY=".length))
					})
					expect(
						dockerRunArgs
							.map((args) => args[args.indexOf("--network") + 1])
							.toSorted((a, b) => (a ?? "").localeCompare(b ?? "")),
					).toEqual([
						"checkfu-runner-r1-env_1-session-sesn_a",
						"checkfu-runner-r1-env_1-session-sesn_b",
					])
					for (const url of proxyUrls) {
						expect(url.hostname).toBe("checkfu-egress")
					}
					const byUser = Object.fromEntries(proxyUrls.map((u) => [u.username, u.password]))
					expect(byUser.sesn_a).toBeDefined()
					expect(byUser.sesn_b).toBeDefined()
					expect(byUser.sesn_a).not.toBe(byUser.sesn_b)
					expect(byUser.sesn_a!.length).toBeGreaterThanOrEqual(32)
					expect(byUser.sesn_b!.length).toBeGreaterThanOrEqual(32)
				}),
			),
	)

	const withFolder = <A, E, R>(use: (folder: string) => Effect.Effect<A, E, R>) =>
		Effect.acquireUseRelease(
			Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), "checkfu-mount-")))),
			use,
			(folder) => Effect.sync(() => rmSync(folder, { recursive: true, force: true })),
		)

	it.live("gives a session's container the folders named on its command line", () =>
		withFolder((folder) =>
			Effect.scoped(
				Effect.gen(function* () {
					mkdirSync(join(folder, "docs"))
					const sigint = makeSigintController()
					const mounts: Array<string> = []
					const named: Array<unknown> = []
					let leases = 0
					const cli = yield* makeTestServer()
					const outcome = yield* cli.run(
						[
							"runner",
							"--environment",
							"env_1",
							"--image",
							"sandbox:test",
							"--mount",
							`${join(folder, "docs")}:docs`,
						],
						{
							env: {
								CHECKFU_RUNNER_KEY: "ckr_test_key",
								CHECKFU_BASE_URL: "http://localhost:1337",
							},
							sigintController: sigint,
							spawn: (args) => {
								if (args.some((arg) => arg.startsWith("checkfu.session="))) {
									mounts.push(...args.filter((_, at) => args[at - 1] === "--mount"))
								}
								return args[0] === "inspect"
									? {
											exitCode: 1,
											stderr: `Error response from daemon: No such container: ${args.at(-1)}`,
										}
									: {
											exitCode: 0,
											stdout:
												{ context: "unix:///var/run/docker.sock\n", version: "28.0.1 28.0.1\n" }[
													args[0] ?? ""
												] ?? "",
										}
							},
							interceptFetch: async (_next, request) => {
								const path = new URL(request.url).pathname
								if (path.endsWith("/work/lease")) {
									leases += 1
									named.push(((await request.clone().json()) as { mounts?: unknown }).mounts)
									if (leases > 1) {
										await new Promise((resolve) => {
											setTimeout(resolve, 20)
										})
									}
									return Response.json({
										type: "work_lease",
										items: leases === 1 ? [item("work_a", "start")] : [],
									})
								}
								if (path.includes("/result")) {
									setTimeout(() => sigint.handleSigint(), 0)
									return Response.json({
										type: "work_result",
										item_id: "work_a",
										result: { exit_code: 0, stdout: "", stderr: "" },
									})
								}
								return Response.json({ type: "work_heartbeat", cancel: [], expired: [] })
							},
						},
					)
					expect(outcome.exitCode, outcome.stderr).toBe(0)
					expect(mounts).toEqual([
						`type=bind,source=${join(folder, "docs")},target=/mnt/host/docs,bind-propagation=rprivate,readonly,bind-recursive=readonly`,
					])
					expect(outcome.stderr).toContain(`${join(folder, "docs")} at /mnt/host/docs, read-only`)
					expect(named[0]).toEqual([{ name: "docs", access: "read_only" }])
				}),
			),
		),
	)

	it.live("refuses a folder it cannot mount safely, before any machine starts", () =>
		withFolder((folder) =>
			Effect.scoped(
				Effect.gen(function* () {
					const config = join(folder, "config")
					mkdirSync(config)
					mkdirSync(join(folder, "docs", "inner"), { recursive: true })
					writeFileSync(join(folder, "file"), "")
					symlinkSync(homedir(), join(folder, "home-link"))
					symlinkSync(config, join(folder, "config-link"))
					symlinkSync(join(folder, "docs", "inner"), join(folder, "inner-link"))
					const docs = join(folder, "docs")
					const cli = yield* makeTestServer()
					const refused = (
						mounts: ReadonlyArray<string>,
						socket = "unix:///var/run/docker.sock",
						versions = "28.0.1 28.0.1",
					) =>
						Effect.gen(function* () {
							const docker: Array<string> = []
							const outcome = yield* cli.run(
								[
									"runner",
									"--environment",
									"env_1",
									"--image",
									"sandbox:test",
									...mounts.flatMap((mount) => ["--mount", mount]),
								],
								{
									env: {
										CHECKFU_RUNNER_KEY: "ckr_test_key",
										CHECKFU_BASE_URL: "http://localhost:1337",
										CHECKFU_CONFIG_DIR: config,
									},
									spawn: (args) => {
										docker.push(args[0] ?? "")
										return { exitCode: 0, stdout: args[0] === "version" ? versions : socket }
									},
								},
							)
							expect(outcome.exitCode).toBe(2)
							expect(docker.filter((command) => command !== "version")).toEqual(["context"])
							return outcome.stderr
						})
					for (const [mounts, reason] of [
						[["docs:docs"], "must be <absolute path>:<name>"],
						[[docs], "must be <absolute path>:<name>"],
						[[`${docs}:rw`], "must be <absolute path>:<name>"],
						[[`${docs}:../docs`], "must be <absolute path>:<name>"],
						[[`${docs}:a`, `${docs}:a:rw`], "twice"],
						[[`${docs}-missing:a`], "does not exist"],
						[[`${join(folder, "file")}:a`], "is not a folder"],
						[["/:root"], "holds your home folder"],
						[[`${homedir()}:home`], "holds your home folder"],
						[[`${dirname(homedir())}:homes:rw`], "holds your home folder"],
						[[`${folder}:parent`], "saved connection"],
						[[`${config}:config`], "saved connection"],
						[[`${join(folder, "home-link")}:home`], "holds your home folder"],
						[[`${join(folder, "config-link")}:config`], "saved connection"],
						[[`${docs}:docs:rw`, `${join(docs, "inner")}:inner`], "inside the other"],
						[[`${join(docs, "inner")}:inner`, `${docs}:docs:rw`], "inside the other"],
						[[`${docs}:docs:rw`, `${join(folder, "inner-link")}:inner`], "inside the other"],
						[[`${docs}:a`, `${docs}:b:rw`], "the same folder"],
					] as const) {
						expect(yield* refused(mounts)).toContain(reason)
					}
					expect(yield* refused([`${docs}:docs`], `unix://${join(docs, "docker.sock")}`)).toContain(
						"Docker's socket",
					)
					expect(yield* refused([`${docs}:docs`], "tcp://10.0.0.1:2375")).toContain(
						"needs a Docker that runs on this machine",
					)
					for (const versions of ["24.0.7 28.0.1", "28.0.1 24.0.7"]) {
						expect(yield* refused([`${docs}:docs`], undefined, versions)).toContain(
							"needs Docker 25 or newer; this one is 24.0.7",
						)
					}
				}),
			),
		),
	)

	it.live("refuses to start without a runner key", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				const outcome = yield* cli.run(["runner", "--environment", "env_1", "--image", "x"], {
					env: { CHECKFU_BASE_URL: "http://localhost:1337" },
				})
				expect(outcome.exitCode).toBe(2)
				expect(outcome.stderr).toContain("Missing CHECKFU_RUNNER_KEY")
			}),
		),
	)
})

// Docker as the runner sees it after an earlier one was killed: the machine it left has other
// folders, so it is removed at the start, and `docker rm` returns a while after it is gone.
const LEFT_BY_A_KILLED_RUNNER = `#!/bin/sh
printf '%s\n' "$*" >> "$FAKE_DOCKER/calls"
case "$1" in
	ps) [ ! -e "$FAKE_DOCKER/machine" ] || echo "m1 other-folders" ;;
	rm) case "$*" in *m1*) rm -f "$FAKE_DOCKER/machine"; sleep 1 ;; esac ;;
	run) sleep 1 ;;
esac
exit 0
`

describe("Ctrl-C while the runner starts", () => {
	const start = async (reached: (state: { calls: string; machine: boolean }) => boolean) => {
		const folder = mkdtempSync(join(tmpdir(), "checkfu-fake-docker-"))
		const calls = () =>
			existsSync(join(folder, "calls")) ? readFileSync(join(folder, "calls"), "utf8") : ""
		const machine = () => existsSync(join(folder, "machine"))
		writeFileSync(join(folder, "docker"), LEFT_BY_A_KILLED_RUNNER, { mode: 0o755 })
		writeFileSync(join(folder, "machine"), "")
		const child = spawn(
			"bun",
			[
				...PINNED_BUN_FLAGS,
				join(import.meta.dirname, "../src/main.ts"),
				"runner",
				"--environment",
				"env_0123456789abcdef01234567",
				"--image",
				"fake",
				"--base-url",
				"http://127.0.0.1:9",
			],
			{
				env: cliProcessEnv({
					PATH: `${folder}:${process.env.PATH}`,
					FAKE_DOCKER: folder,
					CHECKFU_RUNNER_KEY: "ckr_test",
				}),
				stdio: ["ignore", "ignore", "pipe"],
			},
		)
		let stderr = ""
		child.stderr.on("data", (chunk) => {
			stderr += String(chunk)
		})
		const ended = new Promise<number | null>((resolve) => {
			child.once("exit", (code) => resolve(code))
		})
		try {
			await expect
				.poll(() => reached({ calls: calls(), machine: machine() }), {
					timeout: 20_000,
					interval: 10,
				})
				.toBe(true)
			child.kill("SIGINT")
			child.kill("SIGINT")
			return { code: await ended, stderr, calls: calls().trim().split("\n"), machine: machine() }
		} finally {
			child.kill("SIGKILL")
			rmSync(folder, { recursive: true, force: true })
		}
	}

	it("stops as it does later, when an earlier runner's machine is being removed", async () => {
		const stopped = await start(({ machine }) => !machine)
		expect(stopped.stderr).toContain("Runner stopped; its machines were removed.")
		expect(stopped.stderr).not.toContain("Could not lease work")
		expect(stopped.code).toBe(0)
		expect(stopped.calls.filter((call) => call.startsWith("rm -f")).at(-1)).toMatch(/-egress$/u)
	}, 40_000)

	it("removes the forwarder that was being started", async () => {
		const stopped = await start(({ calls }) => /^run /mu.test(calls))
		expect(stopped.code).toBe(130)
		const made = stopped.calls.findIndex((call) => call.startsWith("run "))
		expect(stopped.calls.slice(made + 1).join("\n")).toMatch(/^rm -f \S+-egress$/mu)
	}, 40_000)
})
