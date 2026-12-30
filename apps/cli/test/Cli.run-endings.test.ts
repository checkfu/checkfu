import { expect, it } from "@effect/vitest"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import {
	ACTION_REQUIRED_EXIT_CODE,
	AUTH_EXIT_CODE,
	FAILURE_EXIT_CODE,
	RETRY_EXIT_CODE,
} from "../src/Errors.ts"
import { TEST_API_KEY, makeTestServer } from "./helpers/CliHarness.ts"

const env = { CHECKFU_API_KEY: TEST_API_KEY }
const reply = {
	thinking: null,
	text: "Done",
	input_tokens: 1,
	output_tokens: 1,
	stop_reason: { type: "end_turn" as const },
}
const ran = { duration_ms: 5, output_excerpt: "2 tests failed" }

/** A server whose agent does what the prompt says, and the four commands that wait for its run. */
const world = Effect.gen(function* () {
	const cli = yield* makeTestServer({
		generate: ({ input }) => {
			const asked = input.join(" ")
			if (asked.includes("rejected")) {
				return Effect.fail({
					_tag: "TurnFailed" as const,
					error_type: "model_authentication_error",
					message: "The provider returned 401.",
					terminal: false,
				})
			}
			if (asked.includes("slow")) {
				return Effect.never
			}
			return Effect.succeed({
				...reply,
				...(asked.includes("refuse") ? { stop_reason: { type: "refusal" as const } } : {}),
				...(asked.includes("verify fails")
					? { verification: { ...ran, status: "failed" as const, exit_code: 2 } }
					: {}),
				...(asked.includes("shapeless")
					? {
							output: {
								status: "invalid" as const,
								value: null,
								attempts: 1,
								errors: ["The reply is not valid JSON."],
							},
						}
					: {}),
				...(asked.includes("verify passes")
					? { verification: { ...ran, status: "passed" as const, exit_code: 0 } }
					: {}),
			})
		},
		asks: ({ input }) =>
			input.join(" ").includes("ask")
				? [{ tool_use_id: "tu_1", name: "deploy", mcp_server_name: "docs", input: {} }]
				: [],
	})
	const id = (...args: ReadonlyArray<string>) =>
		Effect.map(cli.run([...args, "--transform", "id", "-r"], { env }), ({ stdout }) =>
			stdout.trim(),
		)
	const agent = yield* id("agents", "create", "--name", "Ends", "--model", "gpt-4o-mini")
	const environment = yield* id("environments", "create", "--name", "Box")
	const session = id("sessions", "create", "--agent", agent, "--environment-id", environment)
	const run = (args: ReadonlyArray<string>) => cli.run(args, { env })
	// Making a channel asks its vendor, so its test runs as the same prompt outside a channel.
	const channelTest = (prompt: string) =>
		cli.run(
			["inbound-channels", "test", "--channel-id", `inc_${"0".repeat(24)}`, "--text", prompt],
			{
				env,
				interceptFetch: async (next, request) => {
					const url = new URL(request.url)
					if (!url.pathname.endsWith("/test")) {
						return next(request)
					}
					const { text } = (await request.json()) as { readonly text: string }
					const answered = await next(
						new Request(new URL("/v1/runs", url), {
							method: "POST",
							headers: {
								authorization: request.headers.get("authorization") ?? "",
								"content-type": "application/json",
							},
							body: JSON.stringify({ agent, prompt: text }),
						}),
					)
					return new Response(answered.body, { status: 200, headers: answered.headers })
				},
			},
		)
	return {
		cli,
		agent,
		run,
		session,
		channelTest,
		commands: {
			"sessions:runs create": (prompt: string, ...flags: ReadonlyArray<string>) =>
				Effect.flatMap(session, (sessionId) =>
					run([
						"sessions:runs",
						"create",
						"--session-id",
						sessionId,
						"--prompt",
						prompt,
						"--wait",
						...flags,
					]),
				),
			"runs create": (prompt: string, ...flags: ReadonlyArray<string>) =>
				run(["runs", "create", "--agent", agent, "--prompt", prompt, ...flags]),
			"agents message": (prompt: string, ...flags: ReadonlyArray<string>) =>
				run(["agents", "message", "--agent-id", agent, "--input", prompt, ...flags]),
		},
	}
})

it.live("ends a command that waited for a run as checkfu run does", () =>
	Effect.scoped(
		Effect.gen(function* () {
			const { commands } = yield* world
			for (const [name, command] of Object.entries(commands)) {
				const answered = yield* command("hello")
				expect(answered.exitCode, name).toBe(0)
				expect(answered.stderr, name).not.toContain("Error")

				const failed = yield* command("be rejected", "--transform", "status", "-r")
				expect(failed.exitCode, name).toBe(AUTH_EXIT_CODE)
				expect(failed.stdout, name).toBe("failed\n")
				expect(failed.stderr, name).toContain("The provider returned 401.")

				const asking = yield* command("ask first")
				expect(asking.exitCode, name).toBe(ACTION_REQUIRED_EXIT_CODE)
				expect(asking.stderr, name).toContain(
					name === "runs create"
						? "Its session is deleted"
						: "checkfu sessions connect --session-id sess_",
				)

				const slow = yield* command("slow", "--timeout-ms", "300")
				expect(slow.exitCode, name).toBe(
					name === "runs create" ? FAILURE_EXIT_CODE : RETRY_EXIT_CODE,
				)
				expect(slow.stderr, name).toContain(
					name === "runs create" ? "timeout: " : "checkfu sessions wait --session-id sess_",
				)
				expect(JSON.parse(slow.stdout), name).toMatchObject({
					status: name === "runs create" ? "stopped" : "running",
				})

				const refused = yield* command("refuse")
				expect(refused.exitCode, name).toBe(FAILURE_EXIT_CODE)
				expect(JSON.parse(refused.stdout), name).toMatchObject({ text: "Done" })
			}
		}),
	),
)

it.live("ends a channel test as its run ended", () =>
	Effect.scoped(
		Effect.gen(function* () {
			const { channelTest } = yield* world
			const answered = yield* channelTest("hello")
			expect(answered.exitCode, answered.stderr).toBe(0)
			expect((yield* channelTest("be rejected")).exitCode).toBe(AUTH_EXIT_CODE)
			expect((yield* channelTest("refuse")).exitCode).toBe(FAILURE_EXIT_CODE)
		}),
	),
)

it.live.each([
	"refusal",
	"budget_reached",
	"budget_unavailable",
	"unreadable",
	"queued",
	"running",
	"no-wait",
] as const)("keeps the compact agent message receipt when checking a %s run", (reason) =>
	Effect.scoped(
		Effect.gen(function* () {
			const { cli, agent } = yield* world
			const requests: Array<string> = []
			const status = reason === "running" ? "running" : "queued"
			const result = yield* cli.run(
				[
					"agents",
					"message",
					"--agent-id",
					agent,
					"--key",
					"review",
					"--input",
					"hello",
					...(reason === "no-wait" ? ["--no-wait"] : []),
				],
				{
					env,
					interceptFetch: async (next, request) => {
						const path = new URL(request.url).pathname
						requests.push(request.method + " " + path)
						if (request.method === "GET" && reason === "unreadable") {
							return Response.json(
								{ error: { type: "permission_error", message: "Forbidden" } },
								{ status: 403 },
							)
						}
						const response = await next(request)
						const body = (await response.json()) as { readonly session_id: string }
						return Response.json(
							{
								...body,
								status,
								text: null,
								stop_reason: null,
								...(request.method === "GET"
									? { held_by: reason === "queued" ? null : { type: reason } }
									: {}),
							},
							{ status: response.status },
						)
					},
				},
			)
			const receipt = JSON.parse(result.stdout) as { session_id: string; run_id: string }
			expect(receipt).toMatchObject({ type: "agent_message", status, run_id: expect.any(String) })
			expect(receipt).not.toHaveProperty("held_by")
			const held =
				reason === "refusal" || reason === "budget_reached" || reason === "budget_unavailable"
			expect(result.exitCode, result.stderr).toBe(
				held ? FAILURE_EXIT_CODE : reason === "no-wait" ? 0 : RETRY_EXIT_CODE,
			)
			if (held) {
				expect(result.stderr).toContain(reason)
			}
			expect(requests).toEqual([
				"POST /v1/agents/" + agent + "/message",
				...(reason === "no-wait" || reason === "running"
					? []
					: [`GET /v1/sessions/${receipt.session_id}/runs/${receipt.run_id}`]),
			])
		}),
	),
)

it.live("leaves a command that did not wait at exit code 0", () =>
	Effect.scoped(
		Effect.gen(function* () {
			const { run, session, commands } = yield* world
			const sent = yield* commands["agents message"]("slow", "--no-wait")
			expect(sent.exitCode, sent.stderr).toBe(0)
			const started = yield* run([
				"sessions:runs",
				"create",
				"--session-id",
				yield* session,
				"--prompt",
				"slow",
			])
			expect(started.exitCode, started.stderr).toBe(0)
		}),
	),
)

it.live("exits 1 when the check a run was asked for did not pass, and keeps its answer", () =>
	Effect.scoped(
		Effect.gen(function* () {
			const { commands, run } = yield* world
			const verify = ["--verify", '{"command":"bun test"}']
			const unverified = yield* commands["sessions:runs create"]("verify fails", ...verify)
			expect(unverified.exitCode).toBe(FAILURE_EXIT_CODE)
			expect(unverified.stderr).toContain("verify command failed with exit code 2")
			const answer = JSON.parse(unverified.stdout) as { readonly session_id: string }
			expect(answer).toMatchObject({
				status: "completed",
				text: "Done",
				verification: { status: "failed", output_excerpt: "2 tests failed" },
			})
			const waited = yield* run(["sessions", "wait", "--session-id", answer.session_id])
			expect(waited.exitCode).toBe(FAILURE_EXIT_CODE)
			expect(waited.stderr).toContain("verify command failed with exit code 2")

			const verified = yield* commands["sessions:runs create"]("verify passes", ...verify)
			expect(verified.exitCode, verified.stderr).toBe(0)

			const schema = ["--output-schema", '{"type":"object","required":["n"]}']
			for (const name of ["sessions:runs create", "runs create"] as const) {
				const shapeless = yield* commands[name]("shapeless", ...schema)
				expect(shapeless.exitCode, name).toBe(FAILURE_EXIT_CODE)
				expect(shapeless.stderr, name).toContain(
					"does not match its output schema: The reply is not valid JSON.",
				)
				expect(JSON.parse(shapeless.stdout), name).toMatchObject({ text: "Done", output: null })
			}
			const rejected = yield* commands["runs create"]("be rejected", ...schema)
			expect(rejected.exitCode).toBe(AUTH_EXIT_CODE)
		}),
	),
)

it.live("says that a turn was interrupted, where it ran and where it is replayed", () =>
	Effect.scoped(
		Effect.gen(function* () {
			const started = yield* Deferred.make<string>()
			const stopped = yield* Deferred.make<void>()
			const cli = yield* makeTestServer({
				generate: ({ session_id, turn }) =>
					turn > 1
						? Effect.succeed(reply)
						: Effect.andThen(
								Deferred.succeed(started, session_id),
								Effect.andThen(
									Deferred.await(stopped),
									Effect.fail({ _tag: "TurnInterrupted" as const }),
								),
							),
				interrupt: () => Effect.asVoid(Deferred.succeed(stopped, undefined)),
			})
			const running = yield* Effect.forkChild(cli.run(["run", "write a book"], { env }))
			const session = yield* Deferred.await(started)
			const interrupt = ["--event", '{"type":"user.interrupt"}']
			const sent = yield* cli.run(
				["sessions:events", "send", "--session-id", session, ...interrupt],
				{ env },
			)
			expect(sent.exitCode, sent.stderr).toBe(0)
			const ended = yield* Fiber.join(running)
			expect(ended.exitCode).toBe(FAILURE_EXIT_CODE)
			expect(ended.stderr).toContain("was interrupted.")

			const replayed = yield* cli.run(["sessions", "connect", session, "--after", "0"], {
				env,
				stdin: "again\n",
			})
			expect(replayed.stderr).toContain("[interrupt]\n")
			expect(replayed.stderr).toContain("[status: idle (interrupted)]\n")
		}),
	),
)
