import { version as cliVersion } from "../package.json"
import { describe, expect, it } from "@effect/vitest"
import { RELEASE_VERSION } from "@checkfu/sdk/Api"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import { FAILURE_EXIT_CODE, USAGE_EXIT_CODE } from "../src/Errors.ts"
import { TEST_API_KEY, makeTestServer } from "./helpers/CliHarness.ts"

describe("checkfu doctor", () => {
	it.live("reports deployment auth, credentials, and runnable models", () =>
		Effect.gen(function* () {
			const cli = yield* makeTestServer(undefined, { configuredProviders: [] })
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
				models: { status: string; sample_models: ReadonlyArray<string> }
			}
			expect(report.auth).toBe("ok")
			expect([report.cli_version, report.server_version]).toEqual([cliVersion, RELEASE_VERSION])
			expect([report.browser, report.browser_note]).toEqual([
				"disabled",
				"Sessions on this deployment get no browser, so browser tools refuse. Deploy with CHECKFU_BROWSER_ENABLED=true to turn it on.",
			])
			expect(report.config.required_secrets).toContain("CHECKFU_API_KEY")
			expect(report.config.provider_secrets).toContain("OPENAI_API_KEY")
			expect(report.models).toEqual({ status: "unconfigured", sample_models: [] })

			const probed = yield* cli.run(["--format", "json", "doctor", "--probe"], { env })
			expect(probed.exitCode).toBe(FAILURE_EXIT_CODE)
			expect(probed.errorMessage).toContain(
				"The probe did not run: this deployment lists no model.",
			)
			expect(probed.errorMessage).toContain("provider-credentials create")
			expect((JSON.parse(probed.stdout) as typeof report).models).toEqual(report.models)
		}),
	)

	it.live("runs a live probe and cleans up temporary resources", () =>
		Effect.gen(function* () {
			const cli = yield* makeTestServer()
			const env = { CHECKFU_API_KEY: TEST_API_KEY }

			const result = yield* cli.run(
				["--format", "json", "doctor", "--probe", "--model", "gpt-4o-mini", "--timeout", "15"],
				{ env },
			)
			expect(result.exitCode, result.stderr).toBe(0)
			const report = JSON.parse(result.stdout) as {
				models: {
					status: string
					probe?: {
						status: string
						model: string
						duration_ms: number
						stop_reason?: string
					}
				}
			}
			expect(report.models.status).toBe("ok")
			expect(report.models.probe?.status).toBe("ok")
			expect(report.models.probe?.model).toBe("gpt-4o-mini")
			expect(report.models.probe?.stop_reason).toBe("end_turn")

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
						models: {
							status: "failed",
							probe: {
								status: "failed",
								error_message: expect.stringContaining(`environment ${envId}`),
							},
						},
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
				.run(["doctor", "--probe", "--model", "gpt-4o-mini"], {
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
						"--model",
						"gpt-4o-mini",
						"--timeout",
						"15",
					],
					{
						env,
						interceptFetch: async (next, request) => {
							if (request.method === "POST" && new URL(request.url).pathname.endsWith("/runs")) {
								prompts.push(await request.clone().text())
							}
							return new URL(request.url).pathname.endsWith("/workspace/commits")
								? Response.json({ data: commits, next_page: null })
								: next(request)
						},
					},
				)
			type Report = {
				models: {
					status: string
					probe?: { status: string; error_message?: string; workspace_commits?: number }
				}
			}

			const unsaved = yield* probe([])
			expect(unsaved.exitCode).toBe(FAILURE_EXIT_CODE)
			const failed = (JSON.parse(unsaved.stdout) as Report).models
			expect(failed.status).toBe("failed")
			expect(failed.probe?.workspace_commits).toBe(0)
			expect(failed.probe?.error_message).toContain("recorded no commit")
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
			const passed = (JSON.parse(saved.stdout) as Report).models
			expect(passed.status).toBe("ok")
			expect(passed.probe?.workspace_commits).toBe(1)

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
				models: { status: string; error_message?: string }
			}
			expect(report.auth).toBe("ok")
			expect(report.provider_credentials_warning).toContain("could not be reached")
			expect(report.models).toEqual({
				status: "unreachable",
				sample_models: [],
				error_message: expect.stringContaining("could not be reached"),
			})
			expect(result.errorMessage).toContain("Models could not be listed")
		}),
	)

	it.live("validates doctor flag combinations", () =>
		Effect.gen(function* () {
			const cli = yield* makeTestServer()
			const env = { CHECKFU_API_KEY: TEST_API_KEY }

			const noProbe = yield* cli.run(["doctor", "--model", "gpt-6.2-sol"], {
				env,
			})
			expect(noProbe.exitCode).toBe(USAGE_EXIT_CODE)
			expect(noProbe.errorMessage).toContain("--probe")

			const badTimeout = yield* cli.run(["doctor", "--timeout", "0"], { env })
			expect(badTimeout.exitCode).toBe(USAGE_EXIT_CODE)
			expect(badTimeout.errorMessage).toContain("--timeout")
		}),
	)

	it.live("exits non-zero with error details when the probe turn fails", () =>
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
				["--format", "json", "doctor", "--probe", "--model", "gpt-4o-mini", "--timeout", "15"],
				{ env },
			)
			expect(result.exitCode).toBe(FAILURE_EXIT_CODE)
			const report = JSON.parse(result.stdout) as {
				models: {
					status: string
					probe?: { status: string; error_type?: string; error_message?: string }
				}
			}
			expect(report.models.status).toBe("failed")
			expect(report.models.probe?.error_type).toBe("native_harness_unavailable")
			expect(report.models.probe?.error_message).toContain("anthropic returned HTTP 400")
			expect(result.errorMessage).toContain("The probe turn failed")

			// Temporary probe environment should still be cleaned up after failure.
			const envs = yield* cli.run(["--format", "json", "environments", "list"], { env })
			expect(envs.exitCode).toBe(0)
			expect(JSON.parse(envs.stdout).data).toEqual([])
		}),
	)
})

it.live("reports a model refusal as a failed probe even with a reply", () =>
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
		const result = yield* cli.run(
			["--format", "json", "doctor", "--probe", "--model", "gpt-4o-mini"],
			{ env: { CHECKFU_API_KEY: TEST_API_KEY } },
		)
		expect(JSON.parse(result.stdout)).toMatchObject({
			models: { probe: { status: "failed", stop_reason: "refusal" } },
		})
		expect(result.exitCode).toBe(FAILURE_EXIT_CODE)
	}),
)
