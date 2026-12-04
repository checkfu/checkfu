import { withScriptBounds } from "@checkfu/cloudflare-harnesses/pi"
import { MAX_AUTOMATION_CODE_OUTPUT_BYTES } from "@checkfu/sdk/Schemas"
import {
	CodemodeSandboxDurableObject,
	createInlineCodemodeSandbox,
} from "@earendil-works/pi-codemode/cloudflare"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import type { SandboxWorkflowRequest, SandboxWorkflowResult } from "./PiCodemode.ts"

// Workerd freezes wall time during synchronous execution and can share an isolate
// between objects. Give short workflow deadlines proportionally less VM fuel.
const WORKFLOW_INTERRUPT_POLLS_PER_SECOND = 5000

const utf8 = new TextEncoder()
const json = Schema.decodeUnknownOption(Schema.Json)

export class CodemodeSandbox extends CodemodeSandboxDurableObject {
	async executeWorkflow({
		script,
		input,
		timeout,
	}: SandboxWorkflowRequest): Promise<SandboxWorkflowResult> {
		const sandbox = withScriptBounds(
			createInlineCodemodeSandbox({
				interruptBudget: Math.min(
					this.maxInterruptBudget,
					timeout * WORKFLOW_INTERRUPT_POLLS_PER_SECOND,
				),
				memoryLimitBytes: this.maxMemoryLimitBytes,
			}),
		)
		const source = `const { trigger, nodes } = JSON.parse(${JSON.stringify(input)});\n${script}`
		// The bounds wrap start(). A workflow declares no host tools or globals.
		const execution = await sandbox.start(source, {
			startedAt: Date.now(),
			seed: Math.floor(Math.random() * 2 ** 32),
			timeoutMs: timeout * 1000,
			onCall: () => undefined,
		}).result
		if (!execution.ok) {
			return { error: execution.error.kind === "timeout" ? "code_timeout" : "code_failed" }
		}
		const output = json(execution.value ?? null)
		if (Option.isNone(output)) {
			return { error: "code_result_invalid" }
		}
		if (utf8.encode(JSON.stringify(output.value)).length > MAX_AUTOMATION_CODE_OUTPUT_BYTES) {
			return { error: "code_result_too_large" }
		}
		return { output: output.value }
	}
}

export default {
	fetch: () => new Response("Not found", { status: 404 }),
}
