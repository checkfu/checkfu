import { describe, expect, it } from "@effect/vitest"
import * as Net from "node:net"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Schedule from "effect/Schedule"
import * as Stream from "effect/Stream"
import { FirstAnswerLimit } from "../src/Client.ts"
import {
	ACTION_REQUIRED_EXIT_CODE,
	AUTH_EXIT_CODE,
	CONFLICT_EXIT_CODE,
	NOT_FOUND_EXIT_CODE,
	RETRY_EXIT_CODE,
	USAGE_EXIT_CODE,
} from "../src/Errors.ts"
import { TEST_API_KEY, makeTestServer } from "./helpers/CliHarness.ts"
import type { CliRunResult } from "./helpers/CliHarness.ts"

interface RunOutput {
	readonly type: string
	readonly id: string
	readonly session_id: string
	readonly turn: number
	readonly status: string
	readonly text: string | null
	readonly stop_reason: { readonly type: string } | null
	readonly usage: { readonly input_tokens: number } | null
	readonly error: { readonly type: string; readonly message: string } | null
}

const listedAgents = (
	result: CliRunResult,
): ReadonlyArray<{ readonly id: string; readonly name: string }> =>
	result.exitCode === 0
		? (
				JSON.parse(result.stdout) as {
					readonly data: ReadonlyArray<{ readonly id: string; readonly name: string }>
				}
			).data
		: []

const waitUntilAgentListed = <E, R>(run: Effect.Effect<CliRunResult, E, R>, name: string) =>
	run.pipe(
		Effect.repeat({
			schedule: Schedule.spaced("5 millis"),
			times: 200,
			until: (result) => listedAgents(result).some((agent) => agent.name === name),
		}),
		Effect.map(listedAgents),
	)

/** The URL of a socket that takes each connection and never writes to it. */
const silentServer = Effect.acquireRelease(
	Effect.promise(
		() =>
			new Promise<{ readonly server: Net.Server; readonly open: Set<Net.Socket> }>((resolve) => {
				const open = new Set<Net.Socket>()
				const server = Net.createServer((socket) => {
					open.add(socket)
					socket.on("error", () => undefined)
				})
				server.listen(0, "127.0.0.1", () => resolve({ server, open }))
			}),
	),
	({ server, open }) =>
		Effect.sync(() => {
			for (const socket of open) {
				socket.destroy()
			}
			server.close()
		}),
).pipe(
	Effect.map(({ server }) => {
		const address = server.address()
		return `http://127.0.0.1:${typeof address === "object" ? address?.port : address}/`
	}),
)

describe("checkfu run", () => {
	it.live("stops before creating the default agent when no models are available", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer(undefined, { configuredProviders: [] })
				const writes: Array<string> = []
				const result = yield* cli.run(["run", "hello"], {
					env: { CHECKFU_API_KEY: TEST_API_KEY },
					interceptFetch: (next, request) => {
						if (request.method !== "GET") {
							writes.push(new URL(request.url).pathname)
						}
						return next(request)
					},
				})
				expect(writes).toEqual([])
				expect(result.exitCode).toBe(1)
				expect(result.stderr).toContain("No models are available")
				expect(result.stderr).toContain("checkfu models list")
			}),
		),
	)

	it.live("keeps agent_ values on the ID path even when a name matches", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				const env = { CHECKFU_API_KEY: TEST_API_KEY }
				const name = "agent_Product Support"
				const created = yield* cli.run(
					["agents", "create", "--name", name, "--model", "gpt-6-luna"],
					{
						env,
					},
				)
				expect(created.exitCode, created.stderr).toBe(0)
				const { id } = JSON.parse(created.stdout) as { id: string }
				yield* waitUntilAgentListed(cli.run(["agents", "list", "--name", name], { env }), name)
				for (const value of [name, "agent_missing"]) {
					const result = yield* cli.run(["run", "--agent", value, "hello"], { env })
					expect(result.exitCode).toBe(NOT_FOUND_EXIT_CODE)
					expect(result.stderr).toContain("agents list --name")
					expect(result.stderr).toContain("request_id")
				}
				const run = yield* cli.run(["run", "--agent", id, "hello"], { env })
				expect(run.exitCode, run.stderr).toBe(0)
			}),
		),
	)

	it.live("compares requested models with the effective Session runtime", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const turns: Array<unknown> = []
				const cli = yield* makeTestServer({
					generate: (args) =>
						Effect.sync(() => {
							turns.push(args)
							return {
								thinking: null,
								text: "ok",
								input_tokens: 1,
								output_tokens: 1,
								stop_reason: { type: "end_turn" as const },
							}
						}),
				})
				const env = { CHECKFU_API_KEY: TEST_API_KEY }
				const pinned = "gpt-6.2-sol"
				const override = "gpt-5.5"
				const created = yield* cli.run(
					["agents", "create", "--name", "Pinned", "--model", pinned],
					{ env },
				)
				const { id } = JSON.parse(created.stdout) as { id: string }
				const first = yield* cli.run(["run", "--agent", id, "--model", override, "hello"], { env })
				expect(first.exitCode, first.stderr).toBe(0)
				const { session_id } = JSON.parse(first.stdout) as RunOutput
				const paths: Array<string> = []
				const run = (...flags: Array<string>) =>
					cli.run(["run", "--session", session_id, ...flags, "again"], {
						env,
						interceptFetch: (next, request) => {
							if (request.method === "POST") {
								paths.push(new URL(request.url).pathname)
							}
							return next(request)
						},
					})
				const select = `/v1/sessions/${session_id}/runtime`
				const prompt = `/v1/sessions/${session_id}/runs`
				for (const [model, change] of [
					[override, false],
					[pinned, true],
					["gpt-6.2-sol-healthcare", true],
					["gpt-6.2-sol-healthcare", false],
					[override, true],
				] as const) {
					const result = yield* run("--model", model)
					expect(result.exitCode, result.stderr).toBe(0)
					expect(paths.splice(0)).toEqual(change ? [select, prompt] : [prompt])
					if (change) {
						expect(turns.at(-1)).toMatchObject({ runtime: { model: { id: model } } })
					}
				}
				expect((yield* run()).exitCode).toBe(0)
				expect(paths.splice(0)).toEqual([prompt])
				expect((yield* run("--model", "unknown-model-for-test")).exitCode).not.toBe(0)
				expect(paths).toEqual([select])
			}),
		),
	)

	it.live("creates a default agent and session, runs the prompt, and prints the reply", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				const env = { CHECKFU_API_KEY: TEST_API_KEY }

				const first = yield* cli.run(["run", "hello"], { env })
				expect(first.exitCode, first.stderr).toBe(0)
				expect(first.stderr).toBe("")
				const output = JSON.parse(first.stdout) as RunOutput
				expect(output.type).toBe("session_run")
				expect(output.session_id).toMatch(/^sess_/)
				expect(output.id).toMatch(/^srun_/)
				expect(output.turn).toBe(1)
				expect(output.status).toBe("completed")
				expect(output.text).toBe("Echo: hello")
				expect(output.stop_reason).toEqual({ type: "end_turn" })
				expect(output.usage).not.toBeNull()
				expect(output.error).toBeNull()

				// Wait for listing projection before checking default agent reuse.
				const agentsAfterFirst = yield* waitUntilAgentListed(
					cli.run(["agents", "list"], { env }),
					"default",
				)
				expect(agentsAfterFirst).toHaveLength(1)

				// A second invocation reuses the existing default agent and supports --raw-output.
				const second = yield* cli.run(["run", "--raw-output", "hello again"], { env })
				expect(second.exitCode, second.stderr).toBe(0)
				expect(second.stderr).toBe("")
				expect(second.stdout).toBe("Echo: hello again\n")

				const agentsAfterSecond = listedAgents(yield* cli.run(["agents", "list"], { env }))
				expect(agentsAfterSecond).toHaveLength(1)
				expect(agentsAfterSecond[0]?.id).toBe(agentsAfterFirst[0]?.id)
			}),
		),
	)

	it.live("reuses an existing session when --session is provided", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const turns: Array<{
					readonly session_id: string
					readonly turn: number
					readonly input: ReadonlyArray<string>
				}> = []
				const cli = yield* makeTestServer({
					generate: (args) =>
						Effect.sync(() => {
							turns.push({
								session_id: args.session_id,
								turn: args.turn,
								input: args.input,
							})
							return {
								thinking: null,
								text: `Turn ${args.turn}: ${args.input.join(" | ")}`,
								input_tokens: 10,
								output_tokens: 5,
								stop_reason: { type: "end_turn" as const },
							}
						}),
				})
				const env = { CHECKFU_API_KEY: TEST_API_KEY }

				const initial = yield* cli.run(["run", "first message"], { env })
				expect(initial.exitCode, initial.stderr).toBe(0)
				const firstOutput = JSON.parse(initial.stdout) as RunOutput
				expect(firstOutput.text).toBe("Turn 1: first message")

				const followUp = yield* cli.run(["run", "--session", firstOutput.session_id, "follow-up"], {
					env,
				})
				expect(followUp.exitCode, followUp.stderr).toBe(0)
				expect(followUp.stderr).toBe("")
				const secondOutput = JSON.parse(followUp.stdout) as RunOutput
				expect(secondOutput.session_id).toBe(firstOutput.session_id)
				expect(secondOutput.status).toBe("completed")
				expect(secondOutput.text).toBe("Turn 2: follow-up")
				expect(turns).toEqual([
					{ session_id: firstOutput.session_id, turn: 1, input: ["first message"] },
					{ session_id: firstOutput.session_id, turn: 2, input: ["follow-up"] },
				])
			}),
		),
	)

	it.live("reports its own turn when it is sent while another turn is running", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const gate = yield* Deferred.make<void>()
				const started = yield* Deferred.make<void>()
				const cli = yield* makeTestServer({
					generate: (args) =>
						Effect.gen(function* () {
							if (args.input.includes("slow")) {
								yield* Deferred.succeed(started, undefined)
								yield* Deferred.await(gate)
							}
							return {
								thinking: null,
								text: `Turn ${args.turn}: ${args.input.join(" | ")}`,
								input_tokens: 10,
								output_tokens: 5,
								stop_reason: { type: "end_turn" as const },
							}
						}),
				})
				const env = { CHECKFU_API_KEY: TEST_API_KEY }
				const initial = JSON.parse((yield* cli.run(["run", "first"], { env })).stdout) as RunOutput
				const session = initial.session_id

				const slow = yield* Effect.forkChild(
					cli.run(["run", "--session", session, "slow"], { env }),
				)
				yield* Deferred.await(started)
				const queued = yield* Effect.forkChild(
					cli.run(["run", "--session", session, "queued"], { env }),
				)
				yield* cli.run(["sessions:inputs", "list", "--session-id", session], { env }).pipe(
					Effect.repeat({
						schedule: Schedule.spaced("10 millis"),
						times: 300,
						until: (result) => result.stdout.includes("queued"),
					}),
				)
				yield* Deferred.succeed(gate, undefined)

				const slowResult = yield* Fiber.join(slow)
				const queuedResult = yield* Fiber.join(queued)
				expect((JSON.parse(slowResult.stdout) as RunOutput).text).toBe("Turn 2: slow")
				expect(queuedResult.exitCode, queuedResult.stderr).toBe(0)
				expect((JSON.parse(queuedResult.stdout) as RunOutput).text).toBe("Turn 3: queued")
			}),
		),
	)

	it.live.each([
		{ reason: "refusal", polls: 0 },
		{ reason: "budget_reached", polls: 1 },
		{ reason: "budget_unavailable", polls: 0 },
	])("stops waiting for a queued message held by $reason", ({ reason, polls }) =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				const env = { CHECKFU_API_KEY: TEST_API_KEY }
				const initial = JSON.parse((yield* cli.run(["run", "first"], { env })).stdout) as RunOutput
				const runsPath = `/v1/sessions/${initial.session_id}/runs`
				let reads = 0
				let sends = 0
				const result = yield* cli.run(
					["run", "--session", initial.session_id, "--timeout", "2", "queued"],
					{
						env,
						interceptFetch: async (next, request) => {
							const path = new URL(request.url).pathname
							const response = await next(request)
							if (request.method === "POST" && path === runsPath) {
								sends++
							} else if (request.method === "GET" && path.startsWith(runsPath + "/")) {
								reads++
							} else {
								return response
							}
							const body = (await response.json()) as RunOutput
							return Response.json(
								{
									...body,
									status: "queued",
									stop_reason: null,
									text: null,
									held_by: reads >= polls ? { type: reason } : null,
								},
								{ status: response.status },
							)
						},
					},
				)
				expect(result.exitCode, result.stderr).toBe(1)
				expect(JSON.parse(result.stdout)).toMatchObject({
					status: "queued",
					held_by: { type: reason },
				})
				expect(result.stderr).toContain(reason)
				expect(result.stderr).toContain("Send another message")
				if (reason !== "refusal") {
					expect(result.stderr).toContain("limit")
				}
				expect({ reads, sends }).toEqual({ reads: polls, sends: 1 })
			}),
		),
	)

	it.live("keeps waiting through a gateway error and reads any other unknown status plainly", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				const env = { CHECKFU_API_KEY: TEST_API_KEY }
				const initial = JSON.parse((yield* cli.run(["run", "first"], { env })).stdout) as RunOutput
				const runsPath = `/v1/sessions/${initial.session_id}/runs`
				// The run is answered as still running, so the command follows it by its ID.
				const answering = (status: number) => {
					let reads = 0
					return async (next: (request: Request) => Promise<Response>, request: Request) => {
						const path = new URL(request.url).pathname
						if (request.method === "POST" && path === runsPath) {
							const created = await next(request)
							const body = (await created.json()) as RunOutput
							return Response.json({ ...body, status: "running" }, { status: created.status })
						}
						if (request.method === "GET" && path.startsWith(`${runsPath}/`)) {
							reads += 1
							if (reads === 1) {
								return new Response("upstream went away", { status })
							}
						}
						return next(request)
					}
				}

				const through = yield* cli.run(["run", "--session", initial.session_id, "again"], {
					env,
					interceptFetch: answering(502),
				})
				expect(through.exitCode, through.stderr).toBe(0)
				expect((JSON.parse(through.stdout) as RunOutput).text).toContain("again")

				const teapot = yield* cli.run(["run", "--session", initial.session_id, "once more"], {
					env,
					interceptFetch: answering(418),
				})
				expect(teapot.exitCode).not.toBe(0)
				expect(teapot.stderr).toContain("did not answer like a Checkfu API (HTTP 418).")
				expect(teapot.stderr).not.toContain("undeclared status code")
			}),
		),
	)

	it.live(
		"prints its own turn's reply when another message starts a later turn before it reads",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const release = Promise.withResolvers<void>()
					const cli = yield* makeTestServer({
						generate: (args) =>
							Effect.promise(() => (args.turn === 2 ? release.promise : Promise.resolve())).pipe(
								Effect.as({
									thinking: null,
									text: `Turn ${args.turn}`,
									input_tokens: 10,
									output_tokens: 5,
									stop_reason: { type: "end_turn" as const },
								}),
							),
					})
					const env = { CHECKFU_API_KEY: TEST_API_KEY }
					const session = (
						JSON.parse((yield* cli.run(["run", "first"], { env })).stdout) as RunOutput
					).session_id
					const sessionPath = `/v1/sessions/${session}`
					let interposed = false
					const result = yield* cli.run(["run", "--session", session, "mine"], {
						env,
						interceptFetch: async (next, request) => {
							if (
								interposed ||
								request.method !== "POST" ||
								new URL(request.url).pathname !== `${sessionPath}/runs`
							) {
								return next(request)
							}
							interposed = true
							const run = next(request)
							const headers = new Headers(request.headers)
							headers.set("content-type", "application/json")
							headers.delete("idempotency-key")
							await next(
								new Request(new URL(`${sessionPath}/events`, request.url), {
									method: "POST",
									headers,
									body: JSON.stringify({
										events: [{ type: "user.message", content: [{ type: "text", text: "later" }] }],
									}),
								}),
							)
							release.resolve()
							return run
						},
					})
					expect(result.exitCode, result.stderr).toBe(0)
					expect(interposed).toBe(true)
					const output = JSON.parse(result.stdout) as RunOutput
					expect(output.text).toBe("Turn 2")
					expect(output.stop_reason).toEqual({ type: "end_turn" })
				}),
			),
	)

	it.live("connect replays a queued message's take-back", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const gate = yield* Deferred.make<void>()
				const started = yield* Deferred.make<void>()
				const cli = yield* makeTestServer({
					generate: (args) =>
						Effect.gen(function* () {
							if (args.input.includes("slow")) {
								yield* Deferred.succeed(started, undefined)
								yield* Deferred.await(gate)
							}
							return {
								thinking: null,
								text: `Turn ${args.turn}`,
								input_tokens: 10,
								output_tokens: 5,
								stop_reason: { type: "end_turn" as const },
							}
						}),
				})
				const env = { CHECKFU_API_KEY: TEST_API_KEY }
				const session = (
					JSON.parse((yield* cli.run(["run", "first"], { env })).stdout) as RunOutput
				).session_id
				const slow = yield* Effect.forkChild(
					cli.run(["run", "--session", session, "slow"], { env }),
				)
				yield* Deferred.await(started)
				yield* Effect.forkChild(cli.run(["run", "--session", session, "take me back"], { env }))
				const listed = yield* cli
					.run(["sessions:inputs", "list", "--session-id", session], { env })
					.pipe(
						Effect.repeat({
							schedule: Schedule.spaced("10 millis"),
							times: 300,
							until: (result) => result.stdout.includes("take me back"),
						}),
					)
				const input = (JSON.parse(listed.stdout) as { data: ReadonlyArray<{ id: string }> }).data[0]
					?.id
				expect(input).toBeDefined()
				const cancelled = yield* cli.run(
					["sessions:inputs", "cancel", "--session-id", session, "--input-id", input ?? ""],
					{ env },
				)
				expect(cancelled.exitCode, cancelled.stderr).toBe(0)
				yield* Deferred.succeed(gate, undefined)
				yield* Fiber.join(slow)

				const shown = yield* Deferred.make<void>()
				let stderr = ""
				const connected = yield* Effect.forkChild(
					cli.run(["sessions", "connect", "--session-id", session, "--after", "0"], {
						env,
						stdin: Stream.never,
						onStderrChunk: (chunk) =>
							Effect.suspend(() => {
								stderr += chunk
								return stderr.includes(`[user message taken back] ${input}`)
									? Deferred.succeed(shown, undefined)
									: Effect.void
							}),
					}),
				)
				yield* Deferred.await(shown).pipe(Effect.timeout("10 seconds"))
				yield* cli.run(["sessions", "archive", "--session-id", session], { env })
				const replay = yield* Fiber.join(connected)
				expect(replay.stdout).not.toContain("take me back")
			}),
		),
	)

	it.live("requires a complete Agent search before choosing or creating an Agent", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				const env = { CHECKFU_API_KEY: TEST_API_KEY }
				const created = yield* cli.run(
					["agents", "create", "--name", "default", "--model", "gpt-6.2-sol"],
					{ env },
				)
				expect(created.exitCode, created.stderr).toBe(0)
				const { id } = JSON.parse(created.stdout) as { id: string }
				const agents = yield* waitUntilAgentListed(cli.run(["agents", "list"], { env }), "default")
				const search = (name: string | undefined, end: number | null, explicitId = false) =>
					Effect.gen(function* () {
						let pages = 0
						const writes: Array<string> = []
						const result = yield* cli.run(
							["run", ...(explicitId ? ["--agent", id] : []), "hello"],
							{
								env,
								interceptFetch: (next, request) => {
									const path = new URL(request.url).pathname
									if (request.method === "GET" && path === "/v1/agents") {
										pages++
										return Promise.resolve(
											Response.json({
												type: "list",
												data: pages === 1 && name !== undefined ? [{ ...agents[0], name }] : [],
												next_page:
													pages === end ? null : name === "DEFAULT" ? "1:same" : `${pages}:agent`,
											}),
										)
									}
									if (request.method === "POST") {
										writes.push(path)
									}
									return next(request)
								},
							},
						)
						return { result, pages, writes }
					})
				for (const name of [undefined, "default", "DEFAULT"]) {
					const { result, pages, writes } = yield* search(name, null)
					expect(result.exitCode, result.stderr).toBe(USAGE_EXIT_CODE)
					expect(result.stderr).toContain("--agent")
					expect(writes).toEqual([])
					expect(pages).toBeLessThanOrEqual(20)
				}
				for (const end of [2, 20]) {
					const { result, pages } = yield* search("default", end)
					expect(result.exitCode, result.stderr).toBe(0)
					expect(pages).toBe(end)
				}
				const direct = yield* search(undefined, null, true)
				expect(direct.pages).toBe(0)
				expect(direct.result.exitCode).toBe(0)
			}),
		),
	)

	it.live("targets a specific agent by ID with --agent", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const seenAgents: Array<string> = []
				const cli = yield* makeTestServer({
					generate: (args) =>
						Effect.sync(() => {
							seenAgents.push(args.agent_id)
							return {
								thinking: null,
								text: `Reply from ${args.agent_id}: ${args.input.join(" ")}`,
								input_tokens: 10,
								output_tokens: 5,
								stop_reason: { type: "end_turn" as const },
							}
						}),
				})
				const env = { CHECKFU_API_KEY: TEST_API_KEY }

				const createdAgent = yield* cli.run(
					["agents", "create", "--name", "Targeted", "--model", "gpt-6.2-sol"],
					{ env },
				)
				expect(createdAgent.exitCode, createdAgent.stderr).toBe(0)
				const { id: agentId } = JSON.parse(createdAgent.stdout) as { readonly id: string }
				expect(agentId).toMatch(/^agent_/)

				const result = yield* cli.run(["run", "--agent", agentId, "hello"], { env })
				expect(result.exitCode, result.stderr).toBe(0)
				expect(result.stderr).toBe("")
				const output = JSON.parse(result.stdout) as RunOutput
				expect(output.status).toBe("completed")
				expect(output.text).toBe(`Reply from ${agentId}: hello`)
				expect(seenAgents).toEqual([agentId])

				const session = yield* cli.run(
					["sessions", "retrieve", "--session-id", output.session_id],
					{
						env,
					},
				)
				expect(session.exitCode, session.stderr).toBe(0)
				const sessionBody = JSON.parse(session.stdout) as {
					readonly agent: { readonly id: string; readonly model: { readonly id: string } }
				}
				expect(sessionBody.agent.id).toBe(agentId)
				expect(sessionBody.agent.model.id).toBe("gpt-6.2-sol")
			}),
		),
	)

	it.live("runs an agent on its workspace model by ID just as by name", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				const settings = yield* cli.run([
					"workspaces",
					"update",
					"--workspace-id",
					"ws_default",
					"--default-model",
					JSON.stringify({ id: "gpt-6-luna", provider_credential_id: null }),
				])
				expect(settings.exitCode, settings.stderr).toBe(0)
				const created = yield* cli.run([
					"agents",
					"create",
					"--name",
					"Demo",
					"--model",
					"workspace-default",
				])
				expect(created.exitCode, created.stderr).toBe(0)
				const { id } = JSON.parse(created.stdout) as { id: string }
				for (const agent of ["Demo", id, JSON.stringify({ type: "agent", id })]) {
					const result = yield* cli.run([
						"run",
						"--agent",
						agent,
						"--model",
						"workspace-default",
						"hello",
					])
					expect(result.exitCode, result.stderr).toBe(0)
					const output = JSON.parse(result.stdout) as RunOutput
					expect(output.status).toBe("completed")
				}
				const pin = yield* cli.run([
					"agents",
					"create-profile",
					"--agent-id",
					id,
					"--name",
					"stable",
					"--at-version",
					"1",
				])
				expect(pin.exitCode, pin.stderr).toBe(0)
				const changed = yield* cli.run([
					"agents",
					"update",
					"--agent-id",
					id,
					"--current-version",
					"1",
					"--model",
					"gpt-6.2-sol",
				])
				expect(changed.exitCode, changed.stderr).toBe(0)
				for (const reference of [{ version: 1 }, { profile: "stable" }]) {
					const agent = JSON.stringify({
						type: "agent",
						id,
						...reference,
						overrides: { model: "gpt-6.2-sol", system: "Answer briefly." },
					})
					const result = yield* cli.run([
						"run",
						"--agent",
						agent,
						"--model",
						"workspace-default",
						"hello",
					])
					expect(result.exitCode, result.stderr).toBe(0)
					const output = JSON.parse(result.stdout) as RunOutput
					const session = yield* cli.run([
						"sessions",
						"retrieve",
						"--session-id",
						output.session_id,
					])
					expect(JSON.parse(session.stdout)).toMatchObject({
						agent: { version: 1 },
						overrides: { system: "Answer briefly." },
					})
				}
				const mismatch = yield* cli.run([
					"run",
					"--agent",
					id,
					"--model",
					"workspace-fast",
					"hello",
				])
				expect(mismatch.exitCode, mismatch.stderr).toBe(USAGE_EXIT_CODE)
				expect(mismatch.stderr).toContain("workspace-fast")
			}),
		),
	)
	it.live("does not send prompts to an unexpected model when the agent changes mid-run", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				const runPromise = Effect.runPromiseWith(yield* Effect.context())
				const settings = yield* cli.run([
					"workspaces",
					"update",
					"--workspace-id",
					"ws_default",
					"--default-model",
					JSON.stringify({ id: "gpt-6-luna", provider_credential_id: null }),
				])
				expect(settings.exitCode, settings.stderr).toBe(0)
				for (const model of ["workspace-default", "gpt-6-luna"]) {
					const name = "Agent-" + model
					const created = yield* cli.run(["agents", "create", "--name", name, "--model", model])
					expect(created.exitCode, created.stderr).toBe(0)
					const { id } = JSON.parse(created.stdout) as { id: string }
					const writes: Array<string> = []
					const result = yield* cli.run(["run", "--agent", name, "--model", model, "hello"], {
						interceptFetch: async (next, request) => {
							if (request.method === "POST") {
								const path = new URL(request.url).pathname
								writes.push(path)
								if (path === "/v1/sessions") {
									const change = await runPromise(
										cli.run([
											"agents",
											"update",
											"--agent-id",
											id,
											"--current-version",
											"1",
											"--model",
											"gpt-6.2-sol",
										]),
									)
									expect(change.exitCode, change.stderr).toBe(0)
								}
							}
							return next(request)
						},
					})
					if (model === "workspace-default") {
						expect(result.exitCode, result.stderr).toBe(CONFLICT_EXIT_CODE)
						expect(result.stderr).toContain("workspace-default")
						expect(result.stderr).toMatch(/Session ses\S+ selected agent version 2/u)
						expect(writes).toEqual(["/v1/sessions"])
					} else {
						expect(result.exitCode, result.stderr).toBe(0)
						const output = JSON.parse(result.stdout) as RunOutput
						const session = yield* cli.run([
							"sessions",
							"retrieve",
							"--session-id",
							output.session_id,
						])
						expect(JSON.parse(session.stdout)).toMatchObject({
							agent: { version: 2 },
							overrides: { model: { id: model } },
						})
					}
				}
			}),
		),
	)
	it.live("runs the version an agent's profile selects, with --model on top", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				const env = { CHECKFU_API_KEY: TEST_API_KEY }
				const created = yield* cli.run(
					["agents", "create", "--name", "Profiled", "--model", "gpt-6.2-sol"],
					{ env },
				)
				const { id } = JSON.parse(created.stdout) as { readonly id: string }
				const pin = ["--agent-id", id, "--name", "stable", "--at-version", "1"]
				const profile = yield* cli.run(["agents", "create-profile", ...pin], { env })
				expect(profile.exitCode, profile.stderr).toBe(0)
				const update = ["--agent-id", id, "--current-version", "1", "--system", "Be brief."]
				const updated = yield* cli.run(["agents", "update", ...update], { env })
				expect(updated.exitCode, updated.stderr).toBe(0)

				const agent = JSON.stringify({ type: "agent", id, profile: "stable" })
				for (const [flags, model] of [
					[[], "gpt-6.2-sol"],
					[["--model", "claude-sonnet-5-5"], "claude-sonnet-5-5"],
				] as const) {
					const result = yield* cli.run(["run", "--agent", agent, ...flags, "hello"], { env })
					expect(result.exitCode, result.stderr).toBe(0)
					const { session_id } = JSON.parse(result.stdout) as RunOutput
					const session = yield* cli.run(["sessions", "retrieve", "--session-id", session_id], {
						env,
					})
					const body = JSON.parse(session.stdout) as {
						readonly agent: { readonly version: number; readonly model: { readonly id: string } }
						readonly overrides?: { readonly model?: { readonly id: string } }
					}
					expect(body.agent.version).toBe(1)
					expect(body.overrides?.model?.id ?? body.agent.model.id).toBe(model)
				}

				const wrong = yield* cli.run(["run", "--agent", '{"type":"agent"}', "hello"], { env })
				expect(wrong.exitCode).toBe(USAGE_EXIT_CODE)
				expect(wrong.stderr).toContain("Invalid --agent")
			}),
		),
	)

	it.live("says that the prompt may still be running when the connection drops", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				const result = yield* cli.run(["run", "hello"], {
					env: { CHECKFU_API_KEY: TEST_API_KEY },
					interceptFetch: async (next, request) => {
						const answer = await next(request)
						if (request.method === "POST" && new URL(request.url).pathname.endsWith("/runs")) {
							throw new TypeError("The socket connection was closed unexpectedly.")
						}
						return answer
					},
				})
				expect(result.exitCode).toBe(7)
				expect(result.stderr).toMatch(/may still be running.*sess_.*before retrying/u)
				expect(result.stderr).not.toContain("may have been done")
			}),
		),
	)

	it.live.each([
		{
			stop: "budget_reached",
			says: "--type session.status_idle --order desc --limit 1.",
		},
		{ stop: "budget_unavailable", says: "a limit could not be read: try again later." },
		{
			stop: "budget_reached",
			budget_stop: { reason: "limit_reached", budget: null, limit: "automation_run" },
			says: "Raise run_budget_micro_usd on the automation whose run is spent, then rerun it",
		},
		{
			stop: "budget_reached",
			budget_stop: {
				reason: "limit_reached",
				budget: { id: "bdg_1", name: "Team", scope_kind: "workspace" },
				limit: "workspace",
			},
			says: 'Budget "Team" (bdg_1) is spent. A workspace admin can raise its hard_limit or pause it',
		},
		{
			stop: "budget_unavailable",
			budget_stop: { reason: "unpriced_request", budget: null, limit: "session" },
			says: "covers a request of unknown price. Remove the limit first.",
		},
	])("exits 1 and says which limit stopped the run and what helps: $says", (stopped) =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				const ended = yield* cli.run(["run", "hello", "--transform", "text", "-r"], {
					env: { CHECKFU_API_KEY: TEST_API_KEY },
					interceptFetch: async (next, request) => {
						const response = await next(request)
						if (request.method !== "POST" || !new URL(request.url).pathname.endsWith("/runs")) {
							return response
						}
						const run = (await response.json()) as object
						return Response.json(
							{
								...run,
								status: "stopped",
								stop_reason: { type: stopped.stop },
								...(stopped.budget_stop === undefined ? {} : { budget_stop: stopped.budget_stop }),
								text: null,
							},
							{ status: response.status },
						)
					},
				})
				expect(ended.exitCode).toBe(1)
				expect(ended.stdout).toBe("")
				expect(ended.stderr).toContain(`ended stopped (${stopped.stop})`)
				expect(ended.stderr).toContain(stopped.says)
			}),
		),
	)

	it.live.each([
		{
			budget_stop: {
				reason: "limit_reached",
				budget: { id: "bdg_1", name: "Support cap", scope_kind: "agent" },
				limit: "workspace",
			},
			says: [
				'Budget "Support cap" (bdg_1) is spent.',
				"budgets update --budget-id bdg_1 --hard-limit INT",
				"budgets pause --budget-id bdg_1",
			],
		},
		{
			budget_stop: {
				reason: "unpriced_request",
				budget: { id: "bdg_1", name: "Support cap", scope_kind: "agent" },
				limit: "workspace",
			},
			says: ['Budget "Support cap" (bdg_1) covers a request of unknown price'],
		},
		{
			budget_stop: { reason: "limit_reached", budget: null, limit: "session" },
			says: ["is reached. Raise the limit first.", "--model-spend-limit-micro-usd INT"],
		},
		{
			budget_stop: { reason: "unpriced_request", budget: null, limit: "session" },
			says: ["--model-spend-limit-micro-usd null"],
		},
	])("names the limit that stopped a run: $says.0", ({ budget_stop, says }) =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				const stopped = yield* cli.run(["run", "hello"], {
					env: { CHECKFU_API_KEY: TEST_API_KEY },
					interceptFetch: async (next, request) => {
						const response = await next(request)
						if (request.method !== "POST" || !new URL(request.url).pathname.endsWith("/runs")) {
							return response
						}
						const run = (await response.json()) as object
						return Response.json(
							{
								...run,
								status: "stopped",
								stop_reason: { type: "budget_reached" },
								budget_stop,
								text: null,
							},
							{ status: response.status },
						)
					},
				})
				expect(stopped.exitCode).toBe(1)
				for (const text of says) {
					expect(stopped.stderr).toContain(text)
				}
				expect(stopped.stderr).not.toContain("To see which limit it was")
				if (budget_stop.limit === "session" && budget_stop.reason === "unpriced_request") {
					const command = stopped.stderr.match(
						/sessions update --session-id [^ ]+ --model-spend-limit-micro-usd null/u,
					)
					if (command === null) {
						throw new Error(stopped.stderr)
					}
					const env = { CHECKFU_API_KEY: TEST_API_KEY }
					const args = command[0].split(" ")
					const limited = yield* cli.run([...args.slice(0, -1), "2000000"], { env })
					expect(limited.exitCode, limited.stderr).toBe(0)
					expect(JSON.parse(limited.stdout)).toMatchObject({
						model_spend_limit_micro_usd: 2_000_000,
					})
					const cleared = yield* cli.run(args, { env })
					expect(cleared.exitCode, cleared.stderr).toBe(0)
					expect(JSON.parse(cleared.stdout)).not.toHaveProperty("model_spend_limit_micro_usd")
				}
			}),
		),
	)

	it.live("names the new session when its first run is refused, and only then", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				const env = { CHECKFU_API_KEY: TEST_API_KEY }
				const created: Array<string> = []
				const refuse = async (
					next: (request: Request) => Promise<Response>,
					request: Request,
				): Promise<Response> => {
					const path = new URL(request.url).pathname
					if (request.method === "POST" && path.endsWith("/runs")) {
						created.push(path.split("/")[3] ?? "")
						return Response.json(
							{
								type: "error",
								error: {
									type: "conflict_error",
									message: "Workspace ws_1 is paused and is not starting new work.",
									code: "workspace_paused",
								},
								request_id: "req_1",
							},
							{ status: 409 },
						)
					}
					return next(request)
				}
				const fresh = yield* cli.run(["run", "hello"], { env, interceptFetch: refuse })
				expect(fresh.exitCode).not.toBe(0)
				expect(fresh.stderr).toContain("is paused and is not starting new work")
				expect(fresh.stderr).toContain(`checkfu run --session ${created[0]}`)

				const again = yield* cli.run(["run", "--session", created[0] ?? "", "hello"], {
					env,
					interceptFetch: refuse,
				})
				expect(again.stderr).toContain("is paused and is not starting new work")
				expect(again.stderr).not.toContain("was created")

				for (const failed of [
					() =>
						Response.json(
							{
								type: "error",
								error: { type: "internal_error", message: "Internal server error." },
								request_id: "req_2",
							},
							{ status: 500 },
						),
					() => new Response("<html>Bad gateway</html>", { status: 502 }),
				]) {
					const unsure = yield* cli.run(["run", "hello"], {
						env,
						interceptFetch: async (next, request) =>
							request.method === "POST" && new URL(request.url).pathname.endsWith("/runs")
								? failed()
								: next(request),
					})
					expect(unsure.stderr).toMatch(/may still be running.*sess_.*before retrying/u)
					expect(unsure.stderr).not.toContain("was created for this run")
				}
			}),
		),
	)

	it.live.each([
		["finding the agent", "GET /v1/agents", "The prompt was not sent"],
		["creating the session", "POST /v1/sessions", "The prompt was not sent"],
		["starting the run", "/runs", "The prompt may still be running"],
	] as const)(
		"ends in time when the server takes the connection and stays silent: %s",
		([, silentAt, says]) =>
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeTestServer()
					const silent = yield* silentServer
					const result = yield* cli
						.run(["run", "--timeout", "2", "hello"], {
							env: { CHECKFU_API_KEY: TEST_API_KEY },
							interceptFetch: (next, request) =>
								`${request.method} ${new URL(request.url).pathname}`.endsWith(silentAt)
									? fetch(silent, { method: request.method, signal: request.signal })
									: next(request),
						})
						.pipe(Effect.timeout("6 seconds"))
					expect(result.exitCode).toBe(RETRY_EXIT_CODE)
					expect(result.stderr).toContain("within 2 seconds")
					expect(result.stderr).toContain(says)
				}),
			),
	)

	it.live("says that the prompt may be running when the answer to it stops half-way", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				const cut = () =>
					new Response(
						new ReadableStream({
							start: (body) => body.enqueue(new TextEncoder().encode('{"id":')),
							pull: (body) => body.error(new Error("socket closed")),
						}),
						{ status: 201, headers: { "content-type": "application/json" } },
					)
				const result = yield* cli.run(["run", "hello"], {
					env: { CHECKFU_API_KEY: TEST_API_KEY },
					interceptFetch: async (next, request) =>
						request.method === "POST" && new URL(request.url).pathname.endsWith("/runs")
							? cut()
							: next(request),
				})
				expect(result.exitCode).toBe(RETRY_EXIT_CODE)
				expect(result.stderr).toContain("The connection failed (POST ")
				expect(result.stderr).toMatch(/may still be running.*sess_.*before retrying/u)
				const write = yield* cli.run(
					["agents", "create", "--name", "A", "--model", "gpt-4o-mini"],
					{
						env: { CHECKFU_API_KEY: TEST_API_KEY },
						interceptFetch: async () => cut(),
					},
				)
				expect(write.exitCode).toBe(RETRY_EXIT_CODE)
				expect(write.stderr).toContain("It may have been done: look before you repeat it.")
				expect(write.stderr).not.toContain("Correct the address")
			}),
		),
	)

	it.live("says that a write answered with a web page may have been done", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				let pages = 0
				const page = async () => {
					pages++
					return new Response("<!doctype html><title>Sign in</title>", {
						headers: { "content-type": "text/html; charset=utf-8" },
					})
				}
				const env = { CHECKFU_API_KEY: TEST_API_KEY }
				const run = (...args: Array<string>) => cli.run(args, { env, interceptFetch: page })
				const address = ["--base-url", "http://localhost:1337"]
				const create = ["agents", "create", "--name", "A", "--model", "gpt-4o-mini", ...address]
				const write = yield* run(...create)
				expect(write.exitCode).toBe(1)
				expect(write.stderr).toContain(
					"The server answered, but not like a Checkfu API (POST http://localhost:1337/v1/agents",
				)
				expect(write.stderr).toContain("It may have been done: look before you repeat it.")
				expect(write.stderr).toContain("The server is http://localhost:1337 (from --base-url).")
				expect(write.stderr).not.toContain("run the command again")
				const keyed = yield* run(...create, "--idempotency-key", "mine")
				expect(keyed.stderr).toContain("Then try again with the same --idempotency-key.")
				expect(keyed.stderr).not.toContain("may have been done")
				const read = yield* run("agents", "list", ...address)
				expect(read.stderr).toContain("did not answer like a Checkfu API")
				expect(read.stderr).not.toContain("may have been done")
				expect(pages).toBe(3)

				const prompt = yield* cli.run(["run", "hello"], {
					env,
					interceptFetch: async (next, request) =>
						request.method === "POST" && new URL(request.url).pathname.endsWith("/runs")
							? page()
							: next(request),
				})
				expect(prompt.stderr).toMatch(/may still be running.*sess_.*before retrying/u)
			}),
		),
	)

	it.live("says that a write answered in a shape this CLI does not know may have been done", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				const env = { CHECKFU_API_KEY: TEST_API_KEY }
				const newer = (path: string) => ({
					env,
					interceptFetch: async (next: (request: Request) => Promise<Response>, request: Request) =>
						request.method === "POST" && new URL(request.url).pathname.endsWith(path)
							? Response.json({ type: "newer" }, { status: 201 })
							: next(request),
				})
				const create = ["agents", "create", "--name", "A", "--model", "gpt-4o-mini"]
				const write = yield* cli.run(create, newer("/agents"))
				expect(write.exitCode).toBe(1)
				expect(write.stderr).toContain("The server answered, but not like a Checkfu API (POST ")
				expect(write.stderr).toContain("that this CLI is as new as the deployment")
				expect(write.stderr).toContain("It may have been done: look before you repeat it.")
				expect(write.stderr).not.toContain("run the command again")
				const prompt = yield* cli.run(["run", "hello"], newer("/runs"))
				expect(prompt.stderr).toMatch(/may still be running.*sess_.*before retrying/u)
			}),
		),
	)

	it.live("names the server of a lost write without telling to run it again", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				const run = (code: string) =>
					cli.run(
						[
							"agents",
							"create",
							"--name",
							"A",
							"--model",
							"m",
							"--base-url",
							"http://localhost:1337",
						],
						{
							env: { CHECKFU_API_KEY: TEST_API_KEY },
							interceptFetch: async () => {
								throw Object.assign(new TypeError("fetch failed"), { code })
							},
						},
					)
				const lost = yield* run("ECONNRESET")
				expect(lost.stderr).toContain("It may have been done: look before you repeat it.")
				expect(lost.stderr).toContain("The server is http://localhost:1337 (from --base-url).")
				expect(lost.stderr).not.toContain("run the command again")
				const unsent = yield* run("ECONNREFUSED")
				expect(unsent.stderr).toContain("Correct the address and run the command again.")
			}),
		),
	)

	it.live("gives up on a silent server, and says that a write may have been done", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				const silent = yield* silentServer
				let requests = 0
				const run = (...args: Array<string>) =>
					cli
						.run(args, {
							env: { CHECKFU_API_KEY: TEST_API_KEY },
							interceptFetch: (_, request) => {
								requests++
								return fetch(silent, { method: request.method, signal: request.signal })
							},
						})
						.pipe(
							Effect.provideService(FirstAnswerLimit, Duration.millis(300)),
							Effect.timeout("6 seconds"),
						)
				const read = yield* run("agents", "list")
				expect(read.exitCode).toBe(RETRY_EXIT_CODE)
				expect(read.stderr).toContain("The server did not answer within 300ms (GET ")
				expect(read.stderr).not.toContain("It may have been done")
				const create = ["agents", "create", "--name", "A", "--model", "gpt-4o-mini"]
				const write = yield* run(...create)
				expect(write.exitCode).toBe(RETRY_EXIT_CODE)
				expect(write.stderr).toContain("It may have been done: look before you repeat it.")
				const keyed = yield* run(...create, "--idempotency-key", "mine")
				expect(keyed.stderr).toContain("with the same --idempotency-key")
				expect(requests).toBe(3)
			}),
		),
	)

	it.live("does not wait for the body of an error answer that stops after its headers", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				const result = yield* cli
					.run(["agents", "list"], {
						env: { CHECKFU_API_KEY: TEST_API_KEY },
						interceptFetch: async () =>
							new Response(new ReadableStream(), {
								status: 503,
								headers: { "content-type": "application/json" },
							}),
					})
					.pipe(Effect.timeout("6 seconds"))
				expect(result.exitCode).toBe(RETRY_EXIT_CODE)
				expect(result.stderr).toContain("HTTP 503 Service Unavailable; try again.")
			}),
		),
	)

	it.live("gives a large body the time its upload needs", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				const result = yield* cli
					.run(["agents", "create", "--name", "A", "--model", "gpt-4o-mini"], {
						stdin: JSON.stringify({ system: "x".repeat(64 * 1024) }),
						env: { CHECKFU_API_KEY: TEST_API_KEY },
						interceptFetch: async (next, request) => {
							await new Promise<void>((done) => {
								setTimeout(done, 600)
							})
							return next(request)
						},
					})
					.pipe(Effect.provideService(FirstAnswerLimit, Duration.millis(300)))
				expect(result.exitCode, result.stderr).toBe(0)
			}),
		),
	)

	it.live("prints a refusal and exits 1 with the reason, as sessions wait does", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer({
					generate: () =>
						Effect.succeed({
							thinking: null,
							text: "I cannot help with that.",
							input_tokens: 1,
							output_tokens: 1,
							stop_reason: { type: "refusal" as const },
						}),
				})
				const env = { CHECKFU_API_KEY: TEST_API_KEY }
				const json = yield* cli.run(["run", "hello"], { env })
				const refused = JSON.parse(json.stdout) as { readonly session_id: string }
				expect(refused).toMatchObject({
					status: "completed",
					stop_reason: { type: "refusal" },
					text: "I cannot help with that.",
				})
				const waited = yield* cli.run(["sessions", "wait", "--session-id", refused.session_id], {
					env,
				})
				expect(JSON.parse(waited.stdout)).toMatchObject({ text: "I cannot help with that." })
				const texts = [["-r"], ["--transform", "text", "-r"]]
				const printed = yield* Effect.forEach(texts, (flags) =>
					cli.run(["run", "hello", ...flags], { env }),
				)
				for (const { stdout } of printed) {
					expect(stdout).toBe("I cannot help with that.\n")
				}
				for (const { exitCode, stderr } of [json, waited, ...printed]) {
					expect(exitCode).toBe(1)
					expect(stderr).toMatch(/Session sess_\w+ run srun_\w+ ended in a refusal/u)
				}
			}),
		),
	)

	it.live("aborts a stalled run request without submitting another prompt", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				const attempts: Array<Request> = []
				const result = yield* cli.run(["run", "--timeout", "1", "hello"], {
					env: { CHECKFU_API_KEY: TEST_API_KEY },
					interceptFetch: (next, request) => {
						if (request.method !== "POST" || !new URL(request.url).pathname.endsWith("/runs")) {
							return next(request)
						}
						attempts.push(request)
						return new Promise<Response>((resolve, reject) => {
							const timer = setTimeout(() => resolve(new Response(null, { status: 400 })), 3000)
							request.signal.addEventListener(
								"abort",
								() => {
									clearTimeout(timer)
									reject(request.signal.reason)
								},
								{ once: true },
							)
						})
					},
				})
				expect(attempts).toHaveLength(1)
				expect(attempts[0]?.signal.aborted).toBe(true)
				expect(result.exitCode).toBe(7)
				expect(result.stderr).toMatch(/sess_.*before retrying/u)
			}),
		),
	)

	it.live("validates the model before creating a Session by agent name or ID", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				const env = { CHECKFU_API_KEY: TEST_API_KEY }
				const name = "Review"
				const created = yield* cli.run(
					["agents", "create", "--name", name, "--model", "gpt-6-luna"],
					{
						env,
					},
				)
				expect(created.exitCode, created.stderr).toBe(0)
				const { id } = JSON.parse(created.stdout) as { id: string }
				yield* waitUntilAgentListed(cli.run(["agents", "list", "--name", name], { env }), name)
				const run = (agent: string, model: string) =>
					cli.run(["run", "--agent", agent, "--model", model, "hello"], { env })
				for (const agent of [name, id]) {
					const rejected = yield* run(agent, "no-such-model")
					expect(rejected.stderr).toContain("400")
				}
				const listed = yield* cli.run(["sessions", "list"], { env })
				expect(JSON.parse(listed.stdout)).toMatchObject({ data: [] })
				for (const agent of [name, id]) {
					const accepted = yield* run(agent, "gpt-5.5")
					expect(accepted.exitCode, accepted.stderr).toBe(0)
					const { session_id } = JSON.parse(accepted.stdout) as RunOutput
					const session = yield* cli.run(["sessions", "retrieve", "--session-id", session_id], {
						env,
					})
					expect(JSON.parse(session.stdout)).toMatchObject({
						agent: { model: { id: "gpt-6-luna" } },
						overrides: { model: { id: "gpt-5.5" } },
					})
				}
			}),
		),
	)

	it.live("supports --agent by name, --environment, --model, and terminal raw output", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const seenEnvironments: Array<string> = []
				const cli = yield* makeTestServer({
					generate: (args) =>
						Effect.sync(() => {
							seenEnvironments.push(args.environment_id)
							return {
								thinking: null,
								text: `Handled: ${args.input.join(" ")}`,
								input_tokens: 10,
								output_tokens: 5,
								stop_reason: { type: "end_turn" as const },
							}
						}),
				})
				const env = { CHECKFU_API_KEY: TEST_API_KEY }

				const createdEnv = yield* cli.run(["environments", "create", "--name", "Custom Env"], {
					env,
				})
				expect(createdEnv.exitCode, createdEnv.stderr).toBe(0)
				const { id: envId } = JSON.parse(createdEnv.stdout) as { readonly id: string }

				const missing = yield* cli.run(["run", "--agent", "Reviewr", "check this"], { env })
				expect(missing.exitCode).toBe(4)
				expect(missing.stderr).toContain("No agent is named Reviewr")
				expect(missing.errorMessage).toContain('agents create --name "Reviewr" --model <model-id>`')
				const createdAgent = yield* cli.run(
					["agents", "create", "--name", "Reviewer", "--model", "gpt-6.2-sol"],
					{ env },
				)
				expect(createdAgent.exitCode, createdAgent.stderr).toBe(0)
				const { id: reviewerId } = JSON.parse(createdAgent.stdout) as { readonly id: string }
				yield* waitUntilAgentListed(
					cli.run(["agents", "list", "--name", "Reviewer"], { env }),
					"Reviewer",
				)
				const runResult = yield* cli.run(
					[
						"run",
						"--agent",
						"Reviewer",
						"--environment",
						envId,
						"--model",
						"gpt-6.2-sol",
						"--timeout",
						"15",
						"check this",
					],
					{ env, stdoutIsTerminal: true },
				)
				expect(runResult.exitCode, runResult.stderr).toBe(0)
				expect(runResult.stderr).toBe("")
				expect(runResult.stdout).toBe("Handled: check this\n")
				expect(seenEnvironments).toEqual([envId])

				const duplicate = yield* cli.run(
					["agents", "create", "--name", "Reviewer", "--model", "gpt-6.2-sol"],
					{ env },
				)
				expect(duplicate.exitCode, duplicate.stderr).toBe(0)
				const { id: duplicateId } = JSON.parse(duplicate.stdout) as { readonly id: string }
				yield* cli.run(["agents", "list", "--name", "Reviewer"], { env }).pipe(
					Effect.repeat({
						schedule: Schedule.spaced("5 millis"),
						times: 200,
						until: (result) => listedAgents(result).length === 2,
					}),
				)
				const ambiguous = yield* cli.run(["run", "--agent", "Reviewer", "check this"], { env })
				expect(ambiguous.exitCode).toBe(2)
				expect(ambiguous.stderr).toContain(reviewerId)
				expect(ambiguous.stderr).toContain(duplicateId)
			}),
		),
	)

	it.live(
		"runs the prompt as a session run, prints the API's session_run, and supports --format / --transform",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeTestServer()
					const env = { CHECKFU_API_KEY: TEST_API_KEY }

					const requests: Array<string> = []
					const polled = yield* cli.run(["run", "--timeout", "10", "hello via poll"], {
						env,
						interceptFetch: (next, request) => {
							requests.push(`${request.method} ${new URL(request.url).pathname}`)
							return next(request)
						},
					})
					expect(polled.exitCode, polled.stderr).toBe(0)
					const polledOutput = JSON.parse(polled.stdout) as RunOutput
					expect(polledOutput.status).toBe("completed")
					expect(polledOutput.text).toBe("Echo: hello via poll")
					expect(polledOutput.stop_reason).toEqual({ type: "end_turn" })
					expect(requests).toContain(`POST /v1/sessions/${polledOutput.session_id}/runs`)
					expect(requests).not.toContain(`POST /v1/sessions/${polledOutput.session_id}/events`)

					// Verify --format json in a terminal, --format raw, and --transform text -r.
					const jsonInTty = yield* cli.run(
						["--format", "json", "run", "--session", polledOutput.session_id, "json check"],
						{ env, stdoutIsTerminal: true },
					)
					expect(jsonInTty.exitCode, jsonInTty.stderr).toBe(0)
					expect((JSON.parse(jsonInTty.stdout) as RunOutput).text).toBe("Echo: json check")

					const rawFormat = yield* cli.run(
						["--format", "raw", "run", "--session", polledOutput.session_id, "raw check"],
						{ env },
					)
					expect(rawFormat.exitCode, rawFormat.stderr).toBe(0)
					expect(rawFormat.stdout).toBe("Echo: raw check\n")

					const transformed = yield* cli.run(
						[
							"--transform",
							"text",
							"-r",
							"run",
							"--session",
							polledOutput.session_id,
							"transform check",
						],
						{ env },
					)
					expect(transformed.exitCode, transformed.stderr).toBe(0)
					expect(transformed.stdout).toBe("Echo: transform check\n")
				}),
			),
	)

	it.live("fails with the turn's error when the turn ends in a session.error", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer({
					generate: () =>
						Effect.fail({
							_tag: "TurnFailed" as const,
							error_type: "model_authentication_error",
							message: "The provider returned 401: API key expired.",
							terminal: false,
						}),
				})
				const env = { CHECKFU_API_KEY: TEST_API_KEY }

				const json = yield* cli.run(["run", "Reply PONG."], { env })
				expect(json.exitCode, json.stderr).toBe(AUTH_EXIT_CODE)
				const output = JSON.parse(json.stdout) as RunOutput
				expect(output.status).toBe("failed")
				expect(output.error).toEqual({
					type: "model_authentication_error",
					message: "The provider returned 401: API key expired.",
				})
				expect(json.errorMessage).toContain("The provider returned 401: API key expired.")

				const raw = yield* cli.run(
					["run", "--session", output.session_id, "--format", "raw", "Again."],
					{ env },
				)
				expect(raw.exitCode).toBe(AUTH_EXIT_CODE)
				expect(raw.stdout).toBe("")
				expect(raw.errorMessage).toContain("model_authentication_error")

				const transformed = yield* cli.run(
					["run", "--session", output.session_id, "--transform", "text", "-r", "Once more."],
					{ env },
				)
				expect(transformed.exitCode).toBe(AUTH_EXIT_CODE)
				expect(transformed.stdout).toBe("")
				expect(transformed.errorMessage).toContain("model_authentication_error")
			}),
		),
	)

	it.live("exits with the action-required code when the turn waits for a tool call", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer({
					asks: (args) =>
						args.turn === 1
							? [
									{
										tool_use_id: "tu_deploy",
										name: "deploy",
										mcp_server_name: "docs",
										input: { target: "prod" },
									},
								]
							: [],
				})
				const env = { CHECKFU_API_KEY: TEST_API_KEY }

				const paused = yield* cli.run(["run", "deploy it"], { env })
				expect(paused.exitCode, paused.stderr).toBe(ACTION_REQUIRED_EXIT_CODE)
				const output = JSON.parse(paused.stdout) as RunOutput
				expect(output.status).toBe("requires_action")
				expect(output.stop_reason?.type).toBe("requires_action")
				expect(paused.errorMessage).toContain(
					`Session ${output.session_id} is waiting for a tool call to be answered.`,
				)
				expect(paused.errorMessage).toContain(` sessions connect --session-id ${output.session_id}`)
				expect(paused.errorMessage).toContain('Any other message, even "yes", cancels the call.')
			}),
		),
	)

	it.live("warns on stderr about an MCP server the run went on without", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer({
					unreachable: ({ turn }) => (turn === 1 ? ["docs"] : []),
				})
				const env = { CHECKFU_API_KEY: TEST_API_KEY }

				const first = yield* cli.run(["run", "hello"], { env })
				expect(first.exitCode, first.stderr).toBe(0)
				const output = JSON.parse(first.stdout) as RunOutput
				expect(first.stderr).toContain(
					"Warning: the run went on without docs: Could not reach docs.\n",
				)

				const second = yield* cli.run(["run", "--session", output.session_id, "again"], { env })
				expect(second.exitCode, second.stderr).toBe(0)
				expect(second.stderr).not.toContain("Warning")
			}),
		),
	)

	it.live("validates flag combinations and missing targets", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				const env = { CHECKFU_API_KEY: TEST_API_KEY }

				const conflict = yield* cli.run(
					["run", "--session", "sess_123", "--agent", "agent_123", "hello"],
					{ env },
				)
				expect(conflict.exitCode).toBe(USAGE_EXIT_CODE)
				expect(conflict.errorMessage).toContain("--session")

				const badTimeout = yield* cli.run(["run", "--timeout", "0", "hello"], { env })
				expect(badTimeout.exitCode).toBe(USAGE_EXIT_CODE)
				expect(badTimeout.errorMessage).toContain("--timeout")

				const dash = yield* cli.run(["run", "-"], { env, stdin: "Summarize this." })
				expect(dash.exitCode).toBe(2)
				expect(dash.stderr).toContain("`checkfu run` does not read stdin")

				const emptyPrompt = yield* cli.run(["run", "   "], { env })
				expect(emptyPrompt.exitCode).toBe(USAGE_EXIT_CODE)
				expect(emptyPrompt.errorMessage).toContain("Prompt")

				const missingAgent = yield* cli.run(["run", "--agent", "agent_missing", "hello"], { env })
				expect(missingAgent.exitCode).toBe(NOT_FOUND_EXIT_CODE)
			}),
		),
	)
})

it.live(
	"shares a default agent between simultaneous first runs and keeps each prompt separate",
	() =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				const both = Promise.withResolvers<void>()
				let arrivals = 0
				const pair = yield* Effect.forEach(
					["one", "two"],
					(prompt) =>
						cli.run(["run", prompt], {
							interceptFetch: async (next, request) => {
								const response = await next(request)
								if (
									request.method === "GET" &&
									new URL(request.url).pathname === "/v1/agents" &&
									arrivals < 2
								) {
									arrivals++
									if (arrivals === 2) {
										both.resolve()
									}
									await both.promise
								}
								return response
							},
						}),
					{ concurrency: 2 },
				)
				const sessions = pair.map((result) => {
					expect(result.exitCode, result.stderr).toBe(0)
					return JSON.parse(result.stdout) as RunOutput
				})
				expect(new Set(sessions.map((output) => output.session_id)).size).toBe(2)
				expect(sessions.map((output) => output.text)).toEqual(["Echo: one", "Echo: two"])
				const agents = listedAgents(yield* cli.run(["agents", "list"]))
				expect(agents.map((agent) => agent.name)).toEqual(["default"])
				const third = yield* cli.run(["run", "three"])
				expect(third.exitCode, third.stderr).toBe(0)
			}),
		),
)
