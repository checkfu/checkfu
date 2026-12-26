import { MAX_WORK_BODY_BYTES } from "@checkfu/sdk/Limits"
import type { RunnerWorkItem, RunnerWorkResult } from "@checkfu/sdk/Schemas"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Base64 from "effect/encoding/Base64"
import * as Fiber from "effect/Fiber"
import * as Result from "effect/Result"
import * as Schedule from "effect/Schedule"
import {
	AUTH_EXIT_CODE,
	NOT_FOUND_EXIT_CODE,
	RETRY_EXIT_CODE,
	failure,
	networkFailure,
} from "../Errors.ts"
import type { CliFailure } from "../Errors.ts"
import type { Machines, Ran } from "./Machines.ts"
import type { SessionAllowlists } from "./SessionAllowlists.ts"
import type { WorkClient } from "./Work.ts"

export const INLINE_WORK_BYTES = 1024 * 1024
const STDERR_KEPT_BYTES = 256 * 1024
const LEASE_WAIT_SECONDS = 25
const REPORT_TIMEOUT = Duration.seconds(10)
const FULL_NOTICE = Duration.seconds(10)
const REMOVAL_TIMEOUT = Duration.seconds(50)

export const STOPPED = "The runner stopped before the work finished."

export interface ServeOptions {
	readonly work: WorkClient
	readonly machines: Machines
	readonly capacity: number
	readonly heartbeatEvery: Duration.Input
	readonly retryAfter: Duration.Input
	readonly stop: Effect.Effect<void>
	readonly log: (line: string) => Effect.Effect<void>
	readonly allowlists?: SessionAllowlists
}

const text = new TextDecoder()

const fatal = (error: CliFailure) =>
	error.exitCode === AUTH_EXIT_CODE || error.exitCode === NOT_FOUND_EXIT_CODE

const tail = (bytes: Uint8Array) =>
	bytes.byteLength <= STDERR_KEPT_BYTES
		? bytes
		: bytes.subarray(bytes.byteLength - STDERR_KEPT_BYTES)

/**
 * Why a machine's start failed, from its result: the runner's error, or docker's message without
 * its usage hint; undefined when it started.
 */
export const machineFailure = (result: RunnerWorkResult): string | undefined => {
	if ("error" in result) {
		return result.error
	}
	if (result.exit_code === 0) {
		return undefined
	}
	const lines = result.stderr
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line !== "" && !/^(?:Run|See) 'docker /u.test(line))
	return lines.length === 0 ? `docker exited with ${result.exit_code}` : lines.join(" / ")
}

const WORK = {
	start: "start the machine",
	exec: "run a command",
	remove: "remove the machine",
} as const

export const serve = (options: ServeOptions): Effect.Effect<void, CliFailure> =>
	Effect.gen(function* () {
		const { work, machines, log } = options
		const jobs = yield* Effect.scope
		const running = new Map<string, Fiber.Fiber<void> | null>()
		const givenUp = new Set<string>()
		let stopping = false
		let freed = Deferred.makeUnsafe<void>()
		const free = () => {
			Deferred.doneUnsafe(freed, Effect.void)
			freed = Deferred.makeUnsafe<void>()
		}

		/** Tries again while Checkfu cannot be reached. A heartbeat ends the work once nobody waits for it. */
		const persist = <A>(call: Effect.Effect<A, CliFailure>) =>
			Effect.retry(call, {
				while: (error) => error.exitCode === RETRY_EXIT_CODE,
				schedule: Schedule.spaced(options.retryAfter),
			})

		const answer = (item: RunnerWorkItem, ran: Ran) =>
			Effect.gen(function* () {
				const stderrBytes = tail(ran.stderr)
				const stderr = text.decode(stderrBytes)
				if (ran.stdoutTruncated === true || ran.stdout.byteLength > MAX_WORK_BODY_BYTES) {
					return {
						error:
							ran.stdoutTruncated === true
								? `The command wrote more than ${MAX_WORK_BODY_BYTES} bytes to stdout; a runner returns at most ${MAX_WORK_BODY_BYTES}.`
								: `The command wrote ${ran.stdout.byteLength} bytes to stdout; a runner returns at most ${MAX_WORK_BODY_BYTES}.`,
					}
				}
				if (ran.stdout.byteLength + stderrBytes.byteLength <= INLINE_WORK_BYTES) {
					return { exit_code: ran.exitCode, stdout: text.decode(ran.stdout), stderr }
				}
				const stdout_file = yield* persist(work.output(item.id, ran.stdout))
				return { exit_code: ran.exitCode, stdout_file, stderr }
			})

		const stdinOf = (item: RunnerWorkItem) =>
			item.stdin_base64 !== null
				? Effect.fromResult(Base64.decode(item.stdin_base64))
				: item.stdin_file !== null
					? persist(work.input(item.id))
					: Effect.undefined

		const perform = (item: RunnerWorkItem): Effect.Effect<RunnerWorkResult> =>
			Effect.gen(function* () {
				if (item.op !== "remove" && item.allowed_hosts !== undefined) {
					options.allowlists?.set(item.session_id, item.allowed_hosts)
				}
				const ran =
					item.op === "start"
						? yield* machines.start(item.session_id)
						: item.op === "remove"
							? yield* machines
									.remove(item.session_id)
									.pipe(
										Effect.tap(() =>
											Effect.sync(() => options.allowlists?.forget(item.session_id)),
										),
									)
							: yield* machines.exec(item.session_id, {
									argv: item.argv,
									cwd: item.cwd,
									env: item.env,
									stdin: yield* stdinOf(item),
								})
				return yield* answer(item, ran)
			}).pipe(Effect.catch((error) => Effect.succeed({ error: error.message })))

		const report = (item: RunnerWorkItem, result: RunnerWorkResult) =>
			Effect.suspend(() => work.report(item.id, result)).pipe(
				Effect.timeoutOrElse({
					duration: REPORT_TIMEOUT,
					orElse: () => Effect.fail(networkFailure("Request timed out.")),
				}),
				persist,
				Effect.catch((error) => log(`Could not report work ${item.id}: ${error.message}`)),
			)

		const tell = (item: RunnerWorkItem, result: RunnerWorkResult) => {
			const failure =
				item.op === "start" ? machineFailure(result) : "error" in result ? result.error : undefined
			return failure === undefined
				? Effect.void
				: log(`Could not ${WORK[item.op]} of session ${item.session_id}: ${failure}`)
		}

		const handle = (item: RunnerWorkItem) => {
			let outcome: RunnerWorkResult = { error: STOPPED }
			return Effect.flatMap(perform(item), (result) => {
				outcome = result
				return Effect.andThen(tell(item, result), report(item, result))
			}).pipe(
				Effect.onInterrupt(() =>
					stopping
						? report(item, outcome).pipe(
								Effect.timeoutOrElse({
									duration: REPORT_TIMEOUT,
									orElse: () => log(`Could not report work ${item.id} before the stop.`),
								}),
							)
						: Effect.void,
				),
				Effect.ensuring(
					Effect.sync(() => {
						running.delete(item.id)
						givenUp.delete(item.id)
						free()
					}),
				),
			)
		}

		const leaseLoop = Effect.gen(function* () {
			const initial = Duration.toMillis(options.retryAfter)
			let delay = initial
			while (true) {
				const room = options.capacity - running.size
				if (room <= 0) {
					const place = Deferred.await(freed)
					yield* place.pipe(
						Effect.timeoutOrElse({
							duration: FULL_NOTICE,
							orElse: () =>
								Effect.andThen(
									log(
										`The runner has had no free place for ${Duration.format(FULL_NOTICE)} (--capacity ${options.capacity}). New work waits until a command ends.`,
									),
									place,
								),
						}),
					)
					continue
				}
				const leased = yield* Effect.result(
					work.lease(room, LEASE_WAIT_SECONDS).pipe(
						Effect.timeoutOrElse({
							duration: Duration.seconds(LEASE_WAIT_SECONDS + 10),
							orElse: () => Effect.fail(networkFailure("Lease request timed out.")),
						}),
					),
				)
				if (Result.isFailure(leased)) {
					if (fatal(leased.failure)) {
						return yield* leased.failure
					}
					yield* log(`Could not lease work: ${leased.failure.message}`)
					yield* Effect.sleep(delay)
					delay = Math.min(delay * 2, 15_000)
					continue
				}
				delay = initial
				for (const item of leased.success) {
					running.set(item.id, null)
					const fiber = yield* Effect.forkIn(handle(item), jobs)
					if (running.has(item.id)) {
						running.set(item.id, fiber)
					}
				}
			}
		})

		const stopItems = (ids: ReadonlyArray<string>) =>
			Fiber.interruptAll(ids.flatMap((id) => running.get(id) ?? []))

		const heartbeatLoop = Effect.forever(
			Effect.gen(function* () {
				yield* Effect.sleep(options.heartbeatEvery)
				// The pending lease keeps an idle runner registered and wakes on submission.
				if (running.size === 0) {
					return
				}
				const beat = yield* Effect.result(
					work.heartbeat([...running.keys()]).pipe(
						Effect.timeoutOrElse({
							duration: Duration.seconds(5),
							orElse: () => Effect.fail(networkFailure("Heartbeat timed out.")),
						}),
					),
				)
				if (Result.isFailure(beat)) {
					if (fatal(beat.failure)) {
						return yield* beat.failure
					}
					yield* log(`Could not send a heartbeat: ${beat.failure.message}`)
					return
				}
				const lost = beat.success.expired.filter((id) => running.has(id) && !givenUp.has(id))
				if (lost.length > 0) {
					for (const id of lost) {
						givenUp.add(id)
					}
					yield* log(
						`Checkfu no longer waits for ${lost.length} ${lost.length === 1 ? "command" : "commands"} of this runner: it had not heard from the runner in time, or was restarted itself. The runner stops ${lost.length === 1 ? "it" : "them"}.`,
					)
				}
				// Not waited for: a command that is slow to stop must not hold up the other sessions' heartbeats.
				yield* Effect.forkIn(stopItems([...beat.success.cancel, ...beat.success.expired]), jobs)
			}),
		)

		const cleanup = Effect.gen(function* () {
			stopping = true
			const held = [...running.keys()]
			// The lease request this runner leaves behind still waits at Checkfu, and would take work.
			const leave = work.heartbeat(held, true).pipe(
				Effect.timeoutOrElse({
					duration: Duration.seconds(2),
					orElse: () => Effect.fail(networkFailure("Request timed out.")),
				}),
				Effect.catch((error) => log(`Could not tell Checkfu of the stop: ${error.message}`)),
			)
			yield* Effect.all([leave, stopItems(held)], { concurrency: "unbounded", discard: true })
			yield* machines.removeAll.pipe(
				Effect.mapError((error) =>
					failure(`Could not remove this runner's machines: ${error.message}`),
				),
				Effect.timeoutOrElse({
					duration: REMOVAL_TIMEOUT,
					orElse: () => Effect.fail(failure("Removing this runner's machines timed out.")),
				}),
			)
		})

		yield* Effect.raceFirst(Effect.raceFirst(leaseLoop, heartbeatLoop), options.stop).pipe(
			Effect.onExit(() => cleanup),
		)
	}).pipe(Effect.scoped)
