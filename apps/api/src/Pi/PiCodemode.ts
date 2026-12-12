import * as Cloudflare from "@alchemy.run/cloudflare"
import type {
	CodemodeRemoteExchange,
	CodemodeRemoteRequest,
} from "@earendil-works/pi-codemode/portable"
import type * as Effect from "effect/Effect"
import { COMPATIBILITY_DATE, TRACE_SAMPLING_RATE } from "../Compatibility.ts"
import { hostOf } from "../WorkerHost.ts"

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
	}
>()(SANDBOX_CLASS) {}

export const codemodeSandboxes = CodemodeSandbox.from(
	hostOf<CodemodeSandbox, typeof CodemodeSandboxWorker>(CodemodeSandboxWorker),
)
