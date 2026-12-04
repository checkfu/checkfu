import { WorkflowCode, WorkflowCodeRefused } from "@checkfu/domain/Automation/WorkflowCode.external"
import {
	MAX_AUTOMATION_CODE_OUTPUT_BYTES,
	MAX_AUTOMATION_DECISION_INPUT_BYTES,
} from "@checkfu/sdk/Schemas"
import { RemoteCodemodeSandbox } from "@earendil-works/pi-codemode/portable"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { withScriptBounds } from "@checkfu/cloudflare-harnesses/pi"
import { codemodeSandboxes } from "../Pi/PiCodemode.ts"
import { placement, placedStub } from "../Placement.ts"

const utf8 = new TextEncoder()
const json = Schema.decodeUnknownOption(Schema.Json)

const refusal = (error_type: string, message: string) =>
	WorkflowCodeRefused.make({ error_type, message, unrecoverable: false })

export const AutomationCodeLive = WorkflowCode.toLayer(
	Effect.gen(function* () {
		const where = yield* Effect.orDie(placement)
		const sandboxFor = placedStub(yield* codemodeSandboxes, where)
		const runPromise = Effect.runPromiseWith(yield* Effect.context<never>())
		return {
			run: Effect.fn(function* ({ call_id, request }) {
				const input = JSON.stringify(request.input)
				if (utf8.encode(input).length > MAX_AUTOMATION_DECISION_INPUT_BYTES) {
					return yield* Effect.fail(
						refusal("code_input_too_large", "The script input exceeds 64 KiB."),
					)
				}
				const sandbox = withScriptBounds(
					new RemoteCodemodeSandbox({
						remote: () => ({
							execute: (command, exchange) =>
								runPromise(sandboxFor(call_id).execute(command, exchange)),
						}),
					}),
				)
				const source = `const { trigger, nodes } = JSON.parse(${JSON.stringify(input)});\n${request.script}`
				const execution = yield* Effect.tryPromise({
					try: (signal) => sandbox.execute(source, { signal, timeoutMs: request.timeout * 1000 }),
					catch: () => refusal("code_unavailable", "The workflow script sandbox is unavailable."),
				})
				if (!execution.ok) {
					return yield* Effect.fail(
						refusal(
							execution.error.kind === "timeout" ? "code_timeout" : "code_failed",
							execution.error.kind === "timeout"
								? "The workflow script timed out."
								: "The workflow script could not complete.",
						),
					)
				}
				const output = json(execution.value ?? null)
				if (Option.isNone(output)) {
					return yield* Effect.fail(
						refusal("code_result_invalid", "The script must return a JSON value."),
					)
				}
				if (utf8.encode(JSON.stringify(output.value)).length > MAX_AUTOMATION_CODE_OUTPUT_BYTES) {
					return yield* Effect.fail(
						refusal("code_result_too_large", "The script result exceeds 2 KiB."),
					)
				}
				return { output: output.value }
			}),
		}
	}),
)
