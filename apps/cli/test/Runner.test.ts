import type { RunnerWorkItem, RunnerWorkResult } from "@checkfu/sdk/Schemas"
import { describe, expect, it } from "@effect/vitest"
import * as Clock from "effect/Clock"
import * as Deferred from "effect/Deferred"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Base64 from "effect/encoding/Base64"
import * as TestClock from "effect/testing/TestClock"
import * as Fiber from "effect/Fiber"
import { httpFailure } from "../src/Errors.ts"
import type { CliFailure } from "../src/Errors.ts"
import type { MachineCommand, Machines, Ran } from "../src/SelfHosted/Machines.ts"
import { INLINE_WORK_BYTES, STOPPED, serve } from "../src/SelfHosted/Serve.ts"
import type { Heartbeat, WorkClient } from "../src/SelfHosted/Work.ts"
import { makeSigintController } from "../src/Signals.ts"
import { makeTestServer } from "./helpers/CliHarness.ts"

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
	readonly exec?: (command: MachineCommand) => Effect.Effect<Ran>
	readonly beat?: (leased: ReadonlyArray<string>) => Heartbeat
	readonly inputs?: Readonly<Record<string, Uint8Array>>
}) => {
	const reports: Array<{ readonly id: string; readonly result: RunnerWorkResult }> = []
	const uploads: Array<{ readonly id: string; readonly size: number }> = []
	const calls: Array<string> = []
	const beats: Array<ReadonlyArray<string>> = []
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
		heartbeat: (leased) =>
			Effect.sync(() => {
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
					"rm",
					"network",
					"network",
					"run",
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
