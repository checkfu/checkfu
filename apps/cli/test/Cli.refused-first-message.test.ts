import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import { expect, it } from "@effect/vitest"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import { CONFLICT_EXIT_CODE, RETRY_EXIT_CODE } from "../src/Errors.ts"
import { TEST_API_KEY, makeTestServer } from "./helpers/CliHarness.ts"
import type { CliRunOptions } from "./helpers/CliHarness.ts"

// The answer asks for half a minute before the next try. A test does not wait for it.
const options: CliRunOptions = {
	env: { CHECKFU_API_KEY: TEST_API_KEY },
	interceptFetch: async (next, request) => {
		const answer = await next(request)
		if (answer.status !== 429) {
			return answer
		}
		const headers = new Headers(answer.headers)
		headers.set("retry-after", "0")
		return new Response(answer.body, { status: 429, headers })
	},
}

/** A workspace whose only place is taken by a turn that goes on until the test ends. */
const fullWorkspace = Effect.gen(function* () {
	const started = yield* Deferred.make<void>()
	const gate = yield* Deferred.make<void>()
	const cli = yield* makeTestServer({
		generate: () =>
			Deferred.succeed(started, undefined).pipe(
				Effect.andThen(Deferred.await(gate)),
				Effect.as({
					thinking: null,
					text: "Done",
					input_tokens: 1,
					output_tokens: 1,
					stop_reason: { type: "end_turn" as const },
				}),
			),
	})
	const run = (...args: ReadonlyArray<string>) => cli.run(args, options)
	const agent = (yield* run(
		"agents",
		"create",
		"--name",
		"A",
		"--model",
		"gpt-6.2-sol",
		"--transform",
		"id",
		"-r",
	)).stdout.trim()
	const slow = yield* Effect.forkChild(run("run", "--agent", agent, "slow"))
	yield* Deferred.await(started)
	const limited = yield* run(
		"workspaces",
		"update",
		"--workspace-id",
		DEFAULT_WORKSPACE_ID,
		"--limits",
		'{"max_running_sessions":1}',
	)
	if (limited.exitCode !== 0) {
		throw new Error(limited.stderr)
	}
	const sessions = run("sessions", "list", "--limit", "50").pipe(
		Effect.map(({ stdout }) =>
			(JSON.parse(stdout) as { readonly data: ReadonlyArray<{ readonly id: string }> }).data.map(
				({ id }) => id,
			),
		),
	)
	yield* Effect.addFinalizer(() =>
		Deferred.succeed(gate, undefined).pipe(Effect.andThen(Fiber.join(slow))),
	)
	return { run, agent, sessions }
})

const events = '{"type":"user.message","content":[{"type":"text","text":"Hello"}]}'

it.live(
	"tells a script not to repeat a command whose message was refused after its session was opened",
	() =>
		Effect.scoped(
			Effect.gen(function* () {
				const { run, agent, sessions } = yield* fullWorkspace
				for (const command of [
					["sessions", "create", "--agent", agent, "--initial-event", events],
					["agents", "message", "--agent-id", agent, "--input", "Hello"],
					["run", "--agent", agent, "Hello"],
				]) {
					const before = yield* sessions
					const refused = yield* run(...command)
					const [opened, ...others] = (yield* sessions).filter((id) => !before.includes(id))
					expect(others).toEqual([])
					expect(refused.errorMessage).toContain(`Session ${opened} was created`)
					expect(refused.errorMessage).toContain("checkfu run --session")
					expect(refused.exitCode, command.join(" ")).toBe(CONFLICT_EXIT_CODE)
				}
			}),
		),
)

it.live("lets a script repeat a refused command that finds the same session, or opened none", () =>
	Effect.scoped(
		Effect.gen(function* () {
			const { run, agent, sessions } = yield* fullWorkspace
			for (const [command, opens] of [
				[
					[
						"sessions",
						"create",
						"--agent",
						agent,
						"--initial-event",
						events,
						"--idempotency-key",
						"one",
					],
					1,
				],
				[["sessions", "create", "--agent", agent, "--initial-event", events, "--key", "two"], 1],
				[["agents", "message", "--agent-id", agent, "--input", "Hello", "--key", "three"], 1],
				[["runs", "create", "--agent", agent, "--prompt", "Hello"], 0],
			] as const) {
				const before = (yield* sessions).length
				for (const _again of [1, 2]) {
					const refused = yield* run(...command)
					expect(refused.exitCode, `${command.join(" ")}: ${refused.stderr}`).toBe(RETRY_EXIT_CODE)
				}
				expect((yield* sessions).length - before, command.join(" ")).toBe(opens)
			}
		}),
	),
)

it.live("removes the temporary doctor session when the workspace refuses its turn", () =>
	Effect.scoped(
		Effect.gen(function* () {
			const { run, sessions } = yield* fullWorkspace
			const before = yield* sessions
			const refused = yield* run("doctor", "--probe", "--model", "gpt-6.2-sol")
			expect(refused.exitCode).toBe(1)
			expect(yield* sessions).toEqual(before)
		}),
	),
)
