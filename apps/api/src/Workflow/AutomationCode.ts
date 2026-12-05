import { WorkflowCode, WorkflowCodeRefused } from "@checkfu/domain/Automation/WorkflowCode.external"
import { MAX_AUTOMATION_DECISION_INPUT_BYTES } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import { codemodeSandboxes } from "../Pi/PiCodemode.ts"
import { placement, placedStub } from "../Placement.ts"

const utf8 = new TextEncoder()

const messages = {
	code_input_too_large: "The script input exceeds 64 KiB.",
	code_unavailable: "The workflow script sandbox is unavailable.",
	code_timeout: "The workflow script timed out.",
	code_failed: "The workflow script could not complete.",
	code_result_invalid: "The script must return a JSON value.",
	code_result_too_large: "The script result exceeds 2 KiB.",
} as const

const refusal = (error_type: keyof typeof messages) =>
	WorkflowCodeRefused.make({ error_type, message: messages[error_type], unrecoverable: false })

export const AutomationCodeLive = WorkflowCode.toLayer(
	Effect.gen(function* () {
		const where = yield* Effect.orDie(placement)
		const sandboxFor = placedStub(yield* codemodeSandboxes, where)
		return {
			run: Effect.fn(function* ({ call_id, request }) {
				const input = JSON.stringify(request.input)
				if (utf8.encode(input).length > MAX_AUTOMATION_DECISION_INPUT_BYTES) {
					return yield* Effect.fail(refusal("code_input_too_large"))
				}
				const result = yield* sandboxFor(call_id)
					.executeWorkflow({
						input,
						script: request.script,
						timeout: request.timeout,
					})
					.pipe(
						Effect.mapError(() => refusal("code_unavailable")),
						// The caller's deadline can elapse while the isolated VM is computing.
						Effect.timeoutOrElse({
							duration: request.timeout * 1000,
							orElse: () => Effect.fail(refusal("code_timeout")),
						}),
					)
				return "error" in result ? yield* Effect.fail(refusal(result.error)) : result
			}),
		}
	}),
)
