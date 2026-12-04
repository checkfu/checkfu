import * as Cloudflare from "@alchemy.run/cloudflare"
import type {
	CodemodeRemoteExchange,
	CodemodeRemoteRequest,
} from "@earendil-works/pi-codemode/portable"
import type * as Effect from "effect/Effect"
import { COMPATIBILITY_DATE } from "../Compatibility.ts"
import { hostOf } from "../WorkerHost.ts"

const SANDBOX_CLASS = "CodemodeSandbox"

export const CodemodeSandboxWorker = Cloudflare.Worker("CodemodeSandboxWorker", {
	main: new URL("./PiCodemodeSandboxWorker.ts", import.meta.url).href,
	compatibility: { date: COMPATIBILITY_DATE },
	workersDev: false,
	codeUpdateStrategy: { mode: "deferred", maxDelay: "6 minutes" },
	env: { [SANDBOX_CLASS]: Cloudflare.DurableObject(SANDBOX_CLASS) },
	observability: { enabled: true },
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
