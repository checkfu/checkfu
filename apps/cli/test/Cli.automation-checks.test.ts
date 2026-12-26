import { WorkflowCodeRefused } from "@checkfu/domain/Automation"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import type { EnvironmentBuild } from "@checkfu/sdk/Schemas"
import type * as Schema from "effect/Schema"
import { runInNewContext } from "node:vm"
import { FAILURE_EXIT_CODE } from "../src/Errors.ts"
import { TEST_API_KEY, makeTestServer } from "./helpers/CliHarness.ts"

const env = { CHECKFU_API_KEY: TEST_API_KEY }
const code = (script: string) => ({
	start: "read",
	nodes: { read: { type: "code", script, then: { out: null, error: null } } },
})
const graphFlags = (graph: { readonly start: string; readonly nodes: object }) => [
	"--start",
	graph.start,
	"--nodes",
	JSON.stringify(graph.nodes),
]

it.live("exits 1 when an automation's test fails, and says at which step", () =>
	Effect.scoped(
		Effect.gen(function* () {
			// Runs the script for real, so that what fails is the script.
			const cli = yield* makeTestServer(undefined, {
				workflowCode: {
					run: ({ request }) =>
						Effect.try({
							try: () => ({
								output: runInNewContext(`(() => { ${request.script} })()`, {
									input: request.input,
								}),
							}),
							catch: (error) =>
								WorkflowCodeRefused.make({
									error_type: "code_failed",
									message: `The workflow script threw: ${error instanceof Error ? error.message : String(error)}`,
									unrecoverable: false,
								}),
						}),
				},
			})
			const saved = yield* cli.run(
				["automations", "create", "--name", "Read", "--transform", "id", "-r"],
				{ env, stdin: JSON.stringify(code("return 1")) },
			)
			expect(saved.exitCode, saved.stderr).toBe(0)
			const test = (script: string, ...flags: ReadonlyArray<string>) =>
				cli.run(
					[
						"automations",
						"test",
						...graphFlags(code(script)),
						"--trigger",
						'{"body":{"n":2}}',
						...flags,
					],
					{ env },
				)
			const id = ["--automation-id", saved.stdout.trim()]

			const passed = yield* test("return input.trigger.body.n + 1", ...id)
			expect(passed.exitCode, passed.stderr).toBe(0)
			expect(passed.stderr).toBe("")
			expect(JSON.parse(passed.stdout)).toMatchObject({ steps: [{ exit: "out", output: 3 }] })

			const failed = yield* test("return input.trigger.body.user.name", ...id)
			expect(failed.exitCode).toBe(FAILURE_EXIT_CODE)
			expect(failed.stderr).toMatch(
				/^Error: The test failed at step read: code_failed: .*threw: .+\n$/u,
			)
			expect(JSON.parse(failed.stdout)).toMatchObject({
				verdict: "failed",
				error: { type: "code_failed" },
			})

			const unsaved = yield* test("return input.trigger.body.user.name")
			expect(unsaved.exitCode).toBe(0)
			expect(JSON.parse(unsaved.stdout)).toMatchObject({ verdict: "waiting" })
			expect(unsaved.stderr).toContain("The test stopped at step read (code)")
			expect(unsaved.stderr).toContain("--automation-id")

			const preview = yield* test("return 1", "--step", '{"node":"read"}')
			expect(preview.exitCode, preview.stderr).toBe(0)
			expect(preview.stderr).toBe("")
		}),
	),
)

it.live("exits 1 when a tool of an automation cannot be used", () =>
	Effect.scoped(
		Effect.gen(function* () {
			const url = "https://tools.example.com/mcp"
			const cli = yield* makeTestServer(undefined, {
				toolCatalog: () =>
					Effect.succeed([{ name: "notify", description: "Tell someone", inputSchema: {} }]),
			})
			const id = (args: ReadonlyArray<string>, body?: Schema.JsonObject) =>
				Effect.map(
					cli.run([...args, "--transform", "id", "-r"], {
						env,
						...(body === undefined ? {} : { stdin: JSON.stringify(body) }),
					}),
					({ stdout }) => stdout.trim(),
				)
			const vault_id = yield* id(["vaults", "create", "--display-name", "Tools"])
			const credential_id = yield* id(["vaults:credentials", "create", "--vault-id", vault_id], {
				auth: {
					type: "static_secret",
					token: "workflow-check-fixture",
					scope: { match: "exact", targets: [url] },
					send: { type: "header", name: "Authorization", value: "Bearer {token}" },
				},
			})
			const tool = (name: string, next: string | null) => ({
				type: "tool",
				target: { type: "mcp", url, name },
				vault_id,
				credential_id,
				arguments: {},
				then: { out: next, error: null },
			})
			const check = (second: string) =>
				cli.run(
					[
						"automations",
						"test-tools",
						...graphFlags({
							start: "tell",
							nodes: { tell: tool("notify", "close"), close: tool(second, null) },
						}),
					],
					{ env },
				)
			const ready = yield* check("notify")
			expect(ready.exitCode, ready.stderr).toBe(0)
			expect(ready.stderr).toBe("")
			expect(JSON.parse(ready.stdout)).toEqual({ checked: 2, problems: [] })

			const broken = yield* check("close_issue")
			expect(broken.exitCode).toBe(FAILURE_EXIT_CODE)
			expect(broken.stderr).toBe(
				"Error: 1 of 2 tools cannot be used. close: The selected MCP tool is unavailable.\n",
			)
			expect(JSON.parse(broken.stdout)).toMatchObject({ problems: [{ node: "close" }] })
		}),
	),
)

it.live("exits 1 when a rebuild of an environment fails, and still prints the build", () =>
	Effect.scoped(
		Effect.gen(function* () {
			const cli = yield* makeTestServer()
			const times = {
				started_at: "2026-12-01T00:00:00.000Z",
				finished_at: "2026-12-01T00:01:00.000Z",
			}
			const rebuild = (build: EnvironmentBuild) =>
				cli.run(["environments", "rebuild", "--environment-id", "env_check"], {
					env,
					interceptFetch: async () => Response.json(build),
				})
			const ready = yield* rebuild({ ...times, state: "ready" })
			expect(ready.exitCode, ready.stderr).toBe(0)
			expect(ready.stderr).toBe("")

			const build: EnvironmentBuild = {
				...times,
				state: "failed",
				error_code: "script",
				log_tail: "Exit code 1.",
			}
			const failed = yield* rebuild(build)
			expect(failed.exitCode).toBe(FAILURE_EXIT_CODE)
			expect(failed.stderr).toBe(
				"Error: The setup failed (script). log_tail holds the end of its output.\n",
			)
			expect(JSON.parse(failed.stdout)).toEqual(build)
		}),
	),
)
