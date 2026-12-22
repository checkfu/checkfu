import { describe, expect, it } from "@effect/vitest"
import { RELEASE_VERSION } from "@checkfu/sdk/Api"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import { FAILURE_EXIT_CODE, USAGE_EXIT_CODE } from "../src/Errors.ts"
import { TEST_API_KEY, makeTestServer } from "./helpers/CliHarness.ts"

describe("checkfu doctor", () => {
	it.live("reports deployment auth, credentials, and harness model readiness", () =>
		Effect.gen(function* () {
			const cli = yield* makeTestServer()
			const env = { CHECKFU_API_KEY: TEST_API_KEY }

			const result = yield* cli.run(["--format", "json", "doctor"], { env })
			expect(result.exitCode, result.stderr).toBe(0)
			const report = JSON.parse(result.stdout) as {
				base_url: string
				auth: string
				cli_version: string
				server_version: string
				browser: string
				browser_note: string
				config: {
					required_secrets: ReadonlyArray<string>
					provider_secrets: ReadonlyArray<string>
					provider_vars: ReadonlyArray<string>
				}
				provider_credentials: ReadonlyArray<unknown>
				harnesses: ReadonlyArray<{
					harness: string
					status: string
					sample_models: ReadonlyArray<string>
				}>
			}
			expect(report.auth).toBe("ok")
			expect([report.cli_version, report.server_version]).toEqual([
				RELEASE_VERSION,
				RELEASE_VERSION,
			])
			expect([report.browser, report.browser_note]).toEqual([
				"disabled",
				"Sessions on this deployment get no browser, so browser tools refuse. Deploy with CHECKFU_BROWSER_ENABLED=true to turn it on.",
			])
			expect(report.config.required_secrets).toContain("CHECKFU_API_KEY")
			expect(report.config.provider_secrets).toContain("OPENAI_API_KEY")
			expect(report.harnesses.map((item) => item.harness)).toEqual(["pi"])
		}),
	)

	it.live("runs a live harness probe and cleans up temporary resources", () =>
		Effect.gen(function* () {
			const cli = yield* makeTestServer()
			const env = { CHECKFU_API_KEY: TEST_API_KEY }

			const result = yield* cli.run(
				[
					"--format",
					"json",
					"doctor",
					"--probe",
					"--harness",
					"pi",
					"--model",
					"gpt-4o-mini",
					"--timeout",
					"15",
				],
				{ env },
			)
			expect(result.exitCode, result.stderr).toBe(0)
			const report = JSON.parse(result.stdout) as {
				harnesses: ReadonlyArray<{
					harness: string
					status: string
					probe?: {
						status: string
						model: string
						duration_ms: number
						stop_reason?: string
					}
				}>
			}
			expect(report.harnesses).toHaveLength(1)
			expect(report.harnesses[0]?.harness).toBe("pi")
			expect(report.harnesses[0]?.status).toBe("ok")
			expect(report.harnesses[0]?.probe?.status).toBe("ok")
			expect(report.harnesses[0]?.probe?.model).toBe("gpt-4o-mini")
			expect(report.harnesses[0]?.probe?.stop_reason).toBe("end_turn")

			// Temporary probe session and environment should be cleaned up.
			const envs = yield* cli.run(["--format", "json", "environments", "list"], { env })
			expect(envs.exitCode).toBe(0)
			expect(JSON.parse(envs.stdout).data).toEqual([])
		}),
	)

	for (const scenario of ["environment", "session", "acquisition", "missing"] as const) {
		it.live(`accounts for ${scenario} during probe cleanup`, () =>
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				const env = { CHECKFU_API_KEY: TEST_API_KEY }
				const attempts: Array<string> = []
				const unavailable = (message: string) =>
					Response.json(
						{
							type: "error",
							error: { type: "service_unavailable", message },
							request_id: "req_doctor",
						},
						{ status: 503 },
					)
				const result = yield* cli.run(
					[
						"--format",
						scenario === "acquisition" ? "pretty" : "json",
						"doctor",
						"--probe",
						"--harness",
						"pi",
						"--model",
						"gpt-4o-mini",
					],
					{
						env,
						interceptFetch: async (next, request) => {
							const path = new URL(request.url).pathname
							if (
								scenario === "acquisition" &&
								path === "/v1/agents" &&
								request.method === "POST"
							) {
								return unavailable("Probe setup failed")
							}
							if (request.method === "DELETE" || path.endsWith("/archive")) {
								attempts.push(path)
								if (scenario === "session" && path.includes("/sessions/")) {
									return Promise.withResolvers<Response>().promise
								}
								if (path.includes("/environments/")) {
									if (scenario === "missing") {
										await next(request)
										return Response.json(
											{
												type: "error",
												error: { type: "not_found_error", message: "already deleted" },
												request_id: "req_missing",
											},
											{ status: 404 },
										)
									}
									return unavailable("private cleanup details")
								}
							}
							return next(request)
						},
					},
				)
				expect(attempts.map((path) => path.split("/")[2])).toEqual(
					scenario === "acquisition" ? ["environments"] : ["sessions", "agents", "environments"],
				)
				if (scenario === "missing") {
					expect(result.exitCode).toBe(0)
					return
				}
				expect(result.exitCode).toBe(FAILURE_EXIT_CODE)
				const output = result.stdout + result.errorMessage
				expect(output).not.toContain("private cleanup details")
				const envId = attempts.at(-1)?.split("/")[3]
				expect(output).toContain(`environment ${envId}`)
				if (scenario === "acquisition") {
					expect(output).toContain("Probe setup failed")
				} else {
					expect(JSON.parse(result.stdout)).toMatchObject({
						harnesses: [
							{
								status: "failed",
								probe: {
									status: "failed",
									error_message: expect.stringContaining(`environment ${envId}`),
								},
							},
						],
					})
				}
				if (scenario === "session") {
					expect(output).toContain(`session ${attempts[0]?.split("/")[3]}`)
				}
				const list = yield* cli.run(["--format", "json", "environments", "list"], { env })
				expect(JSON.parse(list.stdout)).toMatchObject({ data: [{ id: envId }] })
			}),
		)
	}

	it.live("releases acquired probe resources on interruption", () =>
		Effect.gen(function* () {
			const cli = yield* makeTestServer()
			const polling = Promise.withResolvers<void>()
			const released: Array<string> = []
			const probe = yield* cli
				.run(["doctor", "--probe", "--harness", "pi", "--model", "gpt-4o-mini"], {
					env: { CHECKFU_API_KEY: TEST_API_KEY },
					interceptFetch: async (next, request) => {
						const path = new URL(request.url).pathname
						if (request.method === "GET" && path.startsWith("/v1/sessions/")) {
							polling.resolve()
							return Promise.withResolvers<Response>().promise
						}
						if (request.method === "DELETE" || path.endsWith("/archive")) {
							released.push(path.split("/")[2] ?? "")
						}
						return next(request)
					},
				})
				.pipe(Effect.forkChild)
			yield* Effect.promise(() => polling.promise)
			yield* Fiber.interrupt(probe)
			expect(released).toEqual(["sessions", "agents", "environments"])
		}),
	)

	it.live("with --workspace, fails a probe whose session's workspace saved no commit", () =>
		Effect.gen(function* () {
			const cli = yield* makeTestServer()
			const env = { CHECKFU_API_KEY: TEST_API_KEY }
			const prompts: Array<string> = []
			const probe = (commits: ReadonlyArray<unknown>) =>
				cli.run(
					[
						"--format",
						"json",
						"doctor",
						"--probe",
						"--workspace",
						"--harness",
						"pi",
						"--model",
						"gpt-4o-mini",
						"--timeout",
						"15",
					],
					{
						env,
						interceptFetch: async (next, request) => {
							if (request.method === "POST" && new URL(request.url).pathname === "/v1/sessions") {
								prompts.push(await request.clone().text())
							}
							return new URL(request.url).pathname.endsWith("/workspace/commits")
								? Response.json({ data: commits, next_page: null })
								: next(request)
						},
					},
				)
			type Report = {
				harnesses: ReadonlyArray<{
					status: string
					probe?: { status: string; error_message?: string; workspace_commits?: number }
				}>
			}

			const unsaved = yield* probe([])
			expect(unsaved.exitCode).toBe(FAILURE_EXIT_CODE)
			const failed = (JSON.parse(unsaved.stdout) as Report).harnesses[0]
			expect(failed?.status).toBe("failed")
			expect(failed?.probe?.workspace_commits).toBe(0)
			expect(failed?.probe?.error_message).toContain("recorded no commit")
			expect(prompts[0]).toContain("checkfu-doctor-probe.txt")

			const saved = yield* probe([
				{
					type: "session_workspace_commit",
					id: "c1",
					message: "workspace command",
					created_at: "2026-12-18T00:00:00.000Z",
				},
			])
			expect(saved.exitCode, saved.stderr).toBe(0)
			const passed = (JSON.parse(saved.stdout) as Report).harnesses[0]
			expect(passed?.status).toBe("ok")
			expect(passed?.probe?.workspace_commits).toBe(1)

			const noProbe = yield* cli.run(["doctor", "--workspace"], { env })
			expect(noProbe.exitCode).toBe(USAGE_EXIT_CODE)
			expect(noProbe.errorMessage).toContain("--probe")
		}),
	)

	it.live("reports every check when the agent runtime cannot be reached, then exits 1", () =>
		Effect.gen(function* () {
			const cli = yield* makeTestServer()
			const unreachable = () =>
				Response.json(
					{
						type: "error",
						error: {
							type: "service_unavailable",
							message: "The agent runtime could not be reached. Retry shortly.",
						},
						request_id: "req_doctor",
					},
					{ status: 503 },
				)
			const result = yield* cli.run(["--format", "json", "doctor"], {
				env: { CHECKFU_API_KEY: TEST_API_KEY },
				interceptFetch: async (next, request) => {
					const path = new URL(request.url).pathname
					return path === "/v1/models" || path === "/v1/provider_credentials"
						? unreachable()
						: next(request)
				},
			})
			expect(result.exitCode).toBe(FAILURE_EXIT_CODE)
			const report = JSON.parse(result.stdout) as {
				auth: string
				provider_credentials_warning?: string
				harnesses: ReadonlyArray<{ harness: string; status: string; error_message?: string }>
			}
			expect(report.auth).toBe("ok")
			expect(report.provider_credentials_warning).toContain("could not be reached")
			expect(report.harnesses).toEqual([
				{
					harness: "pi",
					status: "unreachable",
					sample_models: [],
					error_message: expect.stringContaining("could not be reached"),
				},
			])
			expect(result.errorMessage).toContain("pi: ")
		}),
	)

	it.live("validates doctor flag combinations", () =>
		Effect.gen(function* () {
			const cli = yield* makeTestServer()
			const env = { CHECKFU_API_KEY: TEST_API_KEY }

			const noHarness = yield* cli.run(["doctor", "--probe", "--model", "gpt-6.2-sol"], { env })
			expect(noHarness.exitCode).toBe(USAGE_EXIT_CODE)
			expect(noHarness.errorMessage).toContain("--harness")

			const noProbe = yield* cli.run(["doctor", "--harness", "pi", "--model", "gpt-6.2-sol"], {
				env,
			})
			expect(noProbe.exitCode).toBe(USAGE_EXIT_CODE)
			expect(noProbe.errorMessage).toContain("--probe")

			const badTimeout = yield* cli.run(["doctor", "--timeout", "0"], { env })
			expect(badTimeout.exitCode).toBe(USAGE_EXIT_CODE)
			expect(badTimeout.errorMessage).toContain("--timeout")
		}),
	)

	it.live("exits non-zero with error details when a probed harness fails", () =>
		Effect.gen(function* () {
			const cli = yield* makeTestServer({
				generate: () =>
					Effect.fail({
						_tag: "TurnFailed" as const,
						error_type: "native_harness_unavailable",
						message:
							"The native harness could not complete the step: anthropic returned HTTP 400 (invalid_request_error): bad beta [operation_id: op_1].",
						terminal: false,
					}),
			})
			const env = { CHECKFU_API_KEY: TEST_API_KEY }

			const result = yield* cli.run(
				[
					"--format",
					"json",
					"doctor",
					"--probe",
					"--harness",
					"pi",
					"--model",
					"gpt-4o-mini",
					"--timeout",
					"15",
				],
				{ env },
			)
			expect(result.exitCode).toBe(FAILURE_EXIT_CODE)
			const report = JSON.parse(result.stdout) as {
				harnesses: ReadonlyArray<{
					harness: string
					status: string
					probe?: { status: string; error_type?: string; error_message?: string }
				}>
			}
			expect(report.harnesses[0]?.status).toBe("failed")
			expect(report.harnesses[0]?.probe?.error_type).toBe("native_harness_unavailable")
			expect(report.harnesses[0]?.probe?.error_message).toContain("anthropic returned HTTP 400")
			expect(result.errorMessage).toContain("Harness check failed")

			// Temporary probe environment should still be cleaned up after failure.
			const envs = yield* cli.run(["--format", "json", "environments", "list"], { env })
			expect(envs.exitCode).toBe(0)
			expect(JSON.parse(envs.stdout).data).toEqual([])
		}),
	)
})
