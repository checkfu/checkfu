import { WorkflowStateWrites } from "@checkfu/domain/Automation"
import { withScriptBounds } from "@checkfu/pi/pi"
import {
	MAX_AUTOMATION_CODE_OUTPUT_BYTES,
	MAX_AUTOMATION_STORED_OUTPUT_BYTES,
	MAX_AUTOMATION_CODE_TIMEOUT_SECONDS,
} from "@checkfu/sdk/Schemas"
import {
	CodemodeSandboxDurableObject,
	createInlineCodemodeSandbox,
} from "@earendil-works/pi-codemode/cloudflare"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import type {
	SandboxWorkflowCall,
	SandboxWorkflowRequest,
	SandboxWorkflowResult,
} from "./PiCodemode.ts"

// Workerd freezes wall time during synchronous execution and can share an isolate
// between objects. Give short workflow deadlines proportionally less VM fuel.
const WORKFLOW_INTERRUPT_POLLS_PER_SECOND = 5000

const utf8 = new TextEncoder()
const json = Schema.decodeUnknownOption(Schema.Json)
const decodeWrites = Schema.decodeUnknownOption(WorkflowStateWrites)
const supports = { script_tools_supported: true, automation_state_supported: true } as const

/** The most of a thrown error's words a failed step keeps. */
const THROWN_MOST = 500

/** What a script threw as its author would read it: "TypeError: x is not a function", cut short. */
const thrownWords = (name: string | undefined, message: string): string => {
	const words =
		name === undefined || name === "" || name === "Error" ? message : `${name}: ${message}`
	return words.length > THROWN_MOST ? `${words.slice(0, THROWN_MOST)}…` : words
}

/** Durable Object implementation executing isolated codemode and workflow scripts. */
export class CodemodeSandbox extends CodemodeSandboxDurableObject {
	async executeWorkflow(
		{ script, input, timeout, tools, state, large_outputs }: SandboxWorkflowRequest,
		call?: SandboxWorkflowCall,
	): Promise<SandboxWorkflowResult> {
		const sandbox = withScriptBounds(
			createInlineCodemodeSandbox({
				interruptBudget: Math.min(
					this.maxInterruptBudget,
					Math.min(timeout, MAX_AUTOMATION_CODE_TIMEOUT_SECONDS) *
						WORKFLOW_INTERRUPT_POLLS_PER_SECOND,
				),
				memoryLimitBytes: this.maxMemoryLimitBytes,
			}),
		)
		const source = `const { trigger, nodes } = JSON.parse(${JSON.stringify(input)});\n${script}`
		let invoked = 0
		let delivered = 0
		const run = sandbox.start(source, {
			startedAt: Date.now(),
			seed: Math.floor(Math.random() * 2 ** 32),
			timeoutMs: timeout * 1000,
			store: state ?? {},
			tools: call === undefined ? [] : (tools ?? []).map((name) => ({ name })),
			onCall: ({ id, name, args }) => {
				if (call === undefined) {
					return
				}
				const ordinal = ++invoked
				void Promise.resolve()
					.then(() => call(name, args, ordinal))
					.then(
						(outcome) => run.deliver(++delivered, Date.now(), id, outcome),
						() =>
							run.deliver(++delivered, Date.now(), id, {
								ok: false,
								message: "The script tool is unavailable.",
							}),
					)
			},
		})
		const execution = await run.result
		if (!execution.ok) {
			const { error } = execution
			if (error.kind === "timeout") {
				return { ...supports, error: "code_timeout" }
			}
			// only what the script itself threw is its author's to read: a sandbox fault says nothing
			return error.kind === "script"
				? { ...supports, error: "code_failed", thrown: thrownWords(error.name, error.message) }
				: { ...supports, error: "code_failed" }
		}
		const output = json(execution.value ?? null)
		if (Option.isNone(output)) {
			return { ...supports, error: "code_result_invalid" }
		}
		const limit =
			large_outputs === true ? MAX_AUTOMATION_STORED_OUTPUT_BYTES : MAX_AUTOMATION_CODE_OUTPUT_BYTES
		if (utf8.encode(JSON.stringify(output.value)).length > limit) {
			return { ...supports, error: "code_result_too_large" }
		}
		if (state === undefined || execution.storeWrites === undefined) {
			return { ...supports, output: output.value }
		}
		const writes = decodeWrites(execution.storeWrites)
		return Option.isNone(writes)
			? { ...supports, error: "code_state_invalid" }
			: { ...supports, output: output.value, state_writes: writes.value }
	}
}

/** Default Worker fetch handler for the internal codemode sandbox host. */
export default {
	fetch: () => new Response("Not found", { status: 404 }),
}
