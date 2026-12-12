import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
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
			expect(result.errorMessage).toContain("Harness probe failed")

			// Temporary probe environment should still be cleaned up after failure.
			const envs = yield* cli.run(["--format", "json", "environments", "list"], { env })
			expect(envs.exitCode).toBe(0)
			expect(JSON.parse(envs.stdout).data).toEqual([])
		}),
	)
})
