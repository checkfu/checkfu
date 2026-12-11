import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Effect from "effect/Effect"
import { mcpLocalRuntimeEnv } from "../Connection/McpDestination.ts"
import { TURN_WORKER_PROPS } from "../Compatibility.ts"
import { piHarnessAiBindingProps } from "../Pi/PiModels.ts"
import { alternateCustomHarnessEnv } from "./CustomHarnessDeployment.ts"
import { AlternateHarnessWorker } from "./AlternateHarness.ts"
import { alternateHarnessRoutes } from "./AlternateHarnessRoutes.ts"
import { DurableHarnessSessionLive } from "./DurableHarnessSession.do.ts"

export default AlternateHarnessWorker.make(
	Effect.gen(function* () {
		const ai = yield* piHarnessAiBindingProps
		return {
			...TURN_WORKER_PROPS,
			source: {
				provider: "@checkfu/api/Harness/HarnessWorkerSource",
				devMode: "bundle",
			},
			workersDev: false,
			observability: { enabled: true, logs: { enabled: true, invocationLogs: false } },
			env: {
				...(yield* alternateCustomHarnessEnv),
				...ai.env,
				...(yield* mcpLocalRuntimeEnv),
				IMAGES: Cloudflare.Images.Images("IMAGES"),
			},
		}
	}),
	alternateHarnessRoutes.pipe(Effect.provide(DurableHarnessSessionLive)),
)
