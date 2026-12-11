import { describe, expect, it } from "vitest"
import {
	classifyNativeStepError,
	extractProviderErrorSummary,
	makeNativeTurnDiagnostics,
	sanitizeDiagnosticDetail,
} from "../src/Harness/NativeDiagnostics.ts"

describe("NativeDiagnostics", () => {
	it("extracts and redacts upstream provider error summaries", () => {
		expect(
			extractProviderErrorSummary(
				"anthropic",
				400,
				JSON.stringify({
					type: "error",
					error: {
						type: "invalid_request_error",
						message:
							"context_management requires beta header (token Bearer secret_abc123 key sk-ant-secret12345678 url https://api.anthropic.com/v1/messages?api_key=leak)",
					},
				}),
			),
		).toBe(
			"anthropic returned HTTP 400 (invalid_request_error): context_management requires beta header (token Bearer [redacted] key [redacted] url https://api.anthropic.com/v1/messages?api_key=[redacted])",
		)

		expect(
			extractProviderErrorSummary(
				"openai",
				429,
				JSON.stringify({
					error: { code: "rate_limit_exceeded", message: "Rate limit reached" },
				}),
			),
		).toBe("openai returned HTTP 429 (rate_limit_exceeded): Rate limit reached")

		expect(extractProviderErrorSummary("openai", 502, "<html>Bad Gateway</html>")).toBe(
			"openai returned HTTP 502",
		)
	})

	it("classifies colocated native step errors without echoing raw container stderr", () => {
		expect(
			classifyNativeStepError(
				new Error(
					"Colocated native harness step failed: Colocated native harness runtime (/srv/container/src/Serve.ts) is not installed in this sandbox image.",
				),
			),
		).toBe("sandbox image is missing the colocated native harness runtime")

		expect(
			classifyNativeStepError(
				new Error(
					"Colocated native harness step failed: Colocated native harness server unavailable (capabilities status 0, runner exited with code 1).",
				),
			),
		).toBe(
			"colocated native harness server unavailable (capabilities status 0, runner exited with code 1)",
		)

		expect(
			classifyNativeStepError(
				new Error("Colocated native harness step failed: status 500 (claude_sdk_failure)"),
			),
		).toBe("native runner failed with HTTP 500 (claude_sdk_failure)")

		const secretAttempt = classifyNativeStepError(
			new Error("Colocated native harness step failed: RAW_SECRET_VALUE_99999"),
		)
		expect(secretAttempt).toBe("colocated native step failed")
		expect(secretAttempt).not.toContain("RAW_SECRET_VALUE_99999")
	})

	it("enriches native_harness_unavailable with root cause and operation_id without bleeding across turns", () => {
		const diagnostics = makeNativeTurnDiagnostics()
		const unavailable = {
			ok: false as const,
			error: {
				_tag: "TurnFailed" as const,
				error_type: "native_harness_unavailable",
				message: "The native harness could not complete the step.",
				terminal: false,
			},
		}

		// Turn 1: upstream 400 + relay 502 + step 500 -> prioritizes upstream provider error.
		diagnostics.beginTurn("op_turn_1")
		diagnostics.noteUpstreamFailure(
			"anthropic",
			400,
			JSON.stringify({
				error: { type: "invalid_request_error", message: "Unknown beta field" },
			}),
		)
		diagnostics.noteRelayFailure("POST", "/v1/messages", 502)
		diagnostics.noteStepFailure(
			new Error("Colocated native harness step failed: status 500 (claude_sdk_failure)"),
		)
		const turn1 = diagnostics.enrichOutcome("op_turn_1", unavailable)
		expect(turn1.error.message).toBe(
			"The native harness could not complete the step: anthropic returned HTTP 400 (invalid_request_error): Unknown beta field [operation_id: op_turn_1].",
		)

		// Turn 2: no upstream failure, only relay + step failure -> includes both and does NOT retain Turn 1's upstream error.
		diagnostics.beginTurn("op_turn_2")
		diagnostics.noteRelayFailure("POST", "/v1/responses", 502)
		diagnostics.noteStepFailure(
			new Error("Colocated native harness step failed: status 500 (engine_failure)"),
		)
		const turn2 = diagnostics.enrichOutcome("op_turn_2", unavailable)
		expect(turn2.error.message).toBe(
			"The native harness could not complete the step: native relay POST /v1/responses returned HTTP 502; native runner failed with HTTP 500 (engine_failure) [operation_id: op_turn_2].",
		)

		// Turn 3: unrelated error type is untouched.
		diagnostics.beginTurn("op_turn_3")
		diagnostics.noteRelayFailure("POST", "/v1/messages", 502)
		const other = {
			ok: false as const,
			error: {
				_tag: "TurnFailed" as const,
				error_type: "native_provider_unavailable",
				message: "Configure credentials.",
				terminal: true,
			},
		}
		expect(diagnostics.enrichOutcome("op_turn_3", other)).toEqual(other)
	})

	it("truncates overly long diagnostic details cleanly", () => {
		const long = "a".repeat(500)
		const result = sanitizeDiagnosticDetail(long, 40)
		expect(result.length).toBe(40)
		expect(result.endsWith("…")).toBe(true)
	})
})
