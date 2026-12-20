import type { WorkflowCodeRequest, WorkflowStateWrites } from "@checkfu/domain/Automation"
import * as Cloudflare from "@alchemy.run/cloudflare"
import type {
	CodemodeOutcome,
	CodemodeRemoteExchange,
	CodemodeRemoteRequest,
} from "@earendil-works/pi-codemode/portable"
import type * as Effect from "effect/Effect"
import type * as Schema from "effect/Schema"
import { COMPATIBILITY_DATE, runsFromSource, TRACE_SAMPLING_RATE } from "../Compatibility.ts"
import { hostOf } from "../WorkerHost.ts"

/** Request payload sent to `CodemodeSandbox.executeWorkflow` for workflow code steps. */
export type SandboxWorkflowRequest = Pick<
	WorkflowCodeRequest,
	"script" | "timeout" | "large_outputs"
> & {
	readonly input: string
	readonly tools?: ReadonlyArray<string>
	readonly state?: Schema.JsonObject
}

/** Host tool invocation callback passed into a workflow codemode sandbox execution. */
export type SandboxWorkflowCall = (
	tool: string,
	args: unknown,
	call: number,
) => Promise<CodemodeOutcome>

/** Result union returned by `CodemodeSandbox.executeWorkflow`. */
export type SandboxWorkflowResult = (
	| { readonly output: Schema.Json; readonly state_writes?: WorkflowStateWrites }
	| {
			readonly error:
				| "code_timeout"
				| "code_failed"
				| "code_result_invalid"
				| "code_result_too_large"
				| "code_state_invalid"
			/** What the script threw, in its own words, cut short: only with `code_failed`. */
			readonly thrown?: string
	  }
) & { readonly script_tools_supported?: true; readonly automation_state_supported?: true }

const SANDBOX_CLASS = "CodemodeSandbox"
const sandboxWorkerEntry = runsFromSource(import.meta.url)
	? "./PiCodemodeSandboxWorker.ts"
	: "./PiCodemodeSandboxWorker.js"

/** Isolated Cloudflare Worker hosting `CodemodeSandbox` Durable Objects. */
export const CodemodeSandboxWorker = Cloudflare.Worker("CodemodeSandboxWorker", {
	main: new URL(sandboxWorkerEntry, import.meta.url).href,
	compatibility: { date: COMPATIBILITY_DATE },
	workersDev: false,
	codeUpdateStrategy: { mode: "deferred", maxDelay: "6 minutes" },
	env: { [SANDBOX_CLASS]: Cloudflare.DurableObject(SANDBOX_CLASS) },
	observability: {
		enabled: true,
		traces: { enabled: true, headSamplingRate: TRACE_SAMPLING_RATE },
	},
	dev: { port: 1342 },
})

/** Durable Object namespace for running isolated codemode and workflow scripts. */
export class CodemodeSandbox extends Cloudflare.DurableObject<
	CodemodeSandbox,
	{
		readonly execute: (
			request: CodemodeRemoteRequest,
			exchange: CodemodeRemoteExchange,
		) => Effect.Effect<void>
		readonly executeWorkflow: (
			request: SandboxWorkflowRequest,
			call?: SandboxWorkflowCall,
		) => Effect.Effect<SandboxWorkflowResult>
	}
>()(SANDBOX_CLASS) {}

/** Effect resolving the `CodemodeSandbox` Durable Object namespace from its host Worker. */
export const codemodeSandboxes = CodemodeSandbox.from(
	hostOf<CodemodeSandbox, typeof CodemodeSandboxWorker>(CodemodeSandboxWorker),
)
