import type {
	WorkflowCodeRequest,
	WorkflowStateWrites,
} from "@checkfu/domain/Automation/WorkflowCode.external"
import * as Cloudflare from "@alchemy.run/cloudflare"
import type {
	CodemodeOutcome,
	CodemodeRemoteExchange,
	CodemodeRemoteRequest,
} from "@earendil-works/pi-codemode/portable"
import type * as Effect from "effect/Effect"
import type * as Schema from "effect/Schema"
import { COMPATIBILITY_DATE, TRACE_SAMPLING_RATE } from "../Compatibility.ts"
import { hostOf } from "../WorkerHost.ts"

export type SandboxWorkflowRequest = Pick<
	WorkflowCodeRequest,
	"script" | "timeout" | "large_outputs"
> & {
	readonly input: string
	readonly tools?: ReadonlyArray<string>
	readonly state?: Schema.JsonObject
}

export type SandboxWorkflowCall = (
	tool: string,
	args: unknown,
	call: number,
) => Promise<CodemodeOutcome>

export type SandboxWorkflowResult = (
	| { readonly output: Schema.Json; readonly state_writes?: WorkflowStateWrites }
	| {
			readonly error:
				| "code_timeout"
				| "code_failed"
				| "code_result_invalid"
				| "code_result_too_large"
				| "code_state_invalid"
	  }
) & { readonly script_tools_supported?: true; readonly automation_state_supported?: true }

const SANDBOX_CLASS = "CodemodeSandbox"
const sandboxWorkerEntry = import.meta.url.endsWith(".ts")
	? "./PiCodemodeSandboxWorker.ts"
	: "./PiCodemodeSandboxWorker.js"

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

export const codemodeSandboxes = CodemodeSandbox.from(
	hostOf<CodemodeSandbox, typeof CodemodeSandboxWorker>(CodemodeSandboxWorker),
)
