import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import { describe, expect, it } from "@effect/vitest"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import {
	ACTION_REQUIRED_EXIT_CODE,
	AUTH_EXIT_CODE,
	FAILURE_EXIT_CODE,
	RETRY_EXIT_CODE,
	USAGE_EXIT_CODE,
} from "../src/Errors.ts"
import { TEST_API_KEY, makeTestServer } from "./helpers/CliHarness.ts"

const env = { CHECKFU_API_KEY: TEST_API_KEY }
const sessionOf = (stdout: string) =>
	(JSON.parse(stdout) as { readonly session_id: string }).session_id
const reply = (text: string) => ({
	thinking: null,
	text,
	input_tokens: 1,
	output_tokens: 1,
	stop_reason: { type: "end_turn" as const },
})

describe("checkfu sessions wait", () => {
	it.live("waits for a turn it did not start and prints its run", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const started = yield* Deferred.make<void>()
				const gate = yield* Deferred.make<void>()
				const cli = yield* makeTestServer({
					generate: (args) =>
						Effect.gen(function* () {
							if (args.input.includes("slow")) {
								yield* Deferred.succeed(started, undefined)
								yield* Deferred.await(gate)
							}
							return reply(`Done: ${args.input.join(" | ")}`)
						}),
				})
				const id = sessionOf((yield* cli.run(["run", "first"], { env })).stdout)
				const wait = (...flags: ReadonlyArray<string>) =>
					cli.run(["sessions", "wait", "--session-id", id, ...flags], { env })

				const finished = yield* wait()
				expect(finished.exitCode, finished.stderr).toBe(0)
				expect(JSON.parse(finished.stdout)).toMatchObject({ turn: 1, text: "Done: first" })

				const slow = yield* Effect.forkChild(cli.run(["run", "--session", id, "slow"], { env }))
				yield* Deferred.await(started)
				const early = yield* wait("--timeout", "1")
				expect(early.exitCode).toBe(RETRY_EXIT_CODE)
				expect(early.stdout).toBe("")
				expect(early.errorMessage).toContain("is not finished after 1 seconds. Turn 2 still runs.")

				const waiting = yield* Effect.forkChild(wait("--timeout", "20"))
				yield* Deferred.succeed(gate, undefined)
				yield* Fiber.join(slow)
				const waited = yield* Fiber.join(waiting)
				expect(waited.exitCode, waited.stderr).toBe(0)
				expect(JSON.parse(waited.stdout)).toMatchObject({ turn: 2, text: "Done: slow" })

				expect((yield* wait("--timeout", "0")).exitCode).toBe(USAGE_EXIT_CODE)
			}),
		),
	)

	it.live("says at the timeout what the session was last seen doing", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				const id = sessionOf((yield* cli.run(["run", "first"], { env })).stdout)
				const seen = (
					more: {
						readonly machine?: {
							readonly state: string
							readonly reason: string
							readonly sleeps_at: string | null
						}
					} | null,
				) =>
					cli
						.run(["sessions", "wait", "--session-id", id, "--timeout", "1"], {
							env,
							interceptFetch: async (dispatch, request) => {
								const answer = await dispatch(request)
								return more === null
									? new Response("", { status: 502 })
									: Response.json({ ...(await answer.json()), settled: false, ...more })
							},
						})
						.pipe(
							Effect.map(({ exitCode, errorMessage }) => {
								expect(exitCode).toBe(RETRY_EXIT_CODE)
								return errorMessage
							}),
						)
				const awake = { state: "awake", sleeps_at: null }
				const [held, busy, other, unanswered] = yield* Effect.all(
					[
						seen({
							machine: {
								...awake,
								reason: "background_process",
								sleeps_at: "2026-12-25T20:00:00.000Z",
							},
						}),
						seen({ machine: { ...awake, reason: "command" } }),
						seen({}),
						seen(null),
					],
					{ concurrency: "unbounded" },
				)
				expect(held).toContain(
					"A background process holds its machine, until 2026-12-25T20:00:00.000Z at the latest.",
				)
				expect(busy).toContain("Its machine is starting or runs a command.")
				expect(other).toContain("a subagent session still runs")
				expect(unanswered).toContain("The deployment did not answer")
			}),
		),
	)

	it.live("exits as the last run ended: waiting for an answer, or failed", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const asking = yield* makeTestServer({
					asks: () => [
						{ tool_use_id: "tu_deploy", name: "deploy", mcp_server_name: "docs", input: {} },
					],
				})
				const paused = sessionOf((yield* asking.run(["run", "deploy it"], { env })).stdout)
				const answer = yield* asking.run(["sessions", "wait", "--session-id", paused], { env })
				expect(answer.exitCode, answer.stderr).toBe(ACTION_REQUIRED_EXIT_CODE)
				expect(JSON.parse(answer.stdout)).toMatchObject({ status: "requires_action" })

				const failing = yield* makeTestServer({
					generate: () =>
						Effect.fail({
							_tag: "TurnFailed" as const,
							error_type: "model_authentication_error",
							message: "The provider returned 401.",
							terminal: false,
						}),
				})
				const failed = sessionOf((yield* failing.run(["run", "hello"], { env })).stdout)
				const ended = yield* failing.run(["sessions", "wait", "--session-id", failed], { env })
				expect(ended.exitCode).toBe(AUTH_EXIT_CODE)
				expect(JSON.parse(ended.stdout)).toMatchObject({ status: "failed" })
			}),
		),
	)

	it.live(
		"fails when the message it waited for was dropped from the queue",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const started = yield* Deferred.make<void>()
					const gate = yield* Deferred.make<void>()
					const cli = yield* makeTestServer({
						generate: (args) =>
							Effect.gen(function* () {
								if (args.input.includes("slow")) {
									yield* Deferred.succeed(started, undefined)
									yield* Deferred.await(gate)
								}
								return reply(`Done: ${args.input.join(" | ")}`)
							}),
					})
					const limitTo = (running: number) =>
						cli.run(
							[
								"workspaces",
								"update",
								"--workspace-id",
								DEFAULT_WORKSPACE_ID,
								"--limits",
								JSON.stringify({ max_running_sessions: running }),
							],
							{ env },
						)
					const create = (...args: ReadonlyArray<string>) =>
						Effect.map(cli.run([...args, "--transform", "id", "-r"], { env }), ({ stdout }) =>
							stdout.trim(),
						)
					const agent = yield* create("agents", "create", "--name", "A", "--model", "gpt-6.2-sol")
					const id = yield* create("sessions", "create", "--agent", agent)
					const slow = yield* Effect.forkChild(cli.run(["run", "slow"], { env }))
					yield* Deferred.await(started)
					expect((yield* limitTo(1)).exitCode).toBe(0)
					const sent = yield* cli.run(
						[
							"sessions:events",
							"send",
							"--session-id",
							id,
							"--event",
							'{"type":"user.message","admission":"queue","content":[{"type":"text","text":"late"}]}',
						],
						{ env },
					)
					expect(sent.exitCode, sent.stderr).toBe(0)
					const wait = cli.run(["sessions", "wait", "--session-id", id, "--timeout", "20"], { env })
					const waiting = yield* Effect.forkChild(wait)
					expect(yield* cli.dropQueuedMessages(id)).not.toBeNull()

					const dropped = yield* Fiber.join(waiting)
					expect(dropped.exitCode).toBe(FAILURE_EXIT_CODE)
					expect(dropped.stdout).toBe("")
					expect(dropped.errorMessage).toContain("waited 60 minutes for a running slot")

					yield* Deferred.succeed(gate, undefined)
					yield* Fiber.join(slow)
					expect((yield* limitTo(5)).exitCode).toBe(0)
					yield* cli.run(["run", "--session", id, "again"], { env })
					const later = yield* wait
					expect(later.exitCode, later.stderr).toBe(0)
					expect(JSON.parse(later.stdout)).toMatchObject({ text: "Done: again" })
				}),
			),
		20_000,
	)
})
