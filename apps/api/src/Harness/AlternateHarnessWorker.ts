import * as Effect from "effect/Effect"
import { COMPATIBILITY_DATE } from "../Compatibility.ts"
import { TURN_CODE_UPDATE_STRATEGY } from "./SessionHost.ts"
import { piHarnessAiBindingProps } from "../Pi/PiModels.ts"
import { alternateCustomHarnessEnv } from "./CustomHarnessDeployment.ts"
import { AlternateHarnessWorker } from "./AlternateHarness.ts"
import { alternateHarnessRoutes } from "./AlternateHarnessRoutes.ts"
import { DurableHarnessSessionLive } from "./DurableHarnessSession.do.ts"

export default AlternateHarnessWorker.make(
	Effect.gen(function* () {
		const ai = yield* piHarnessAiBindingProps
		return {
			source: {
				provider: "@checkfu/api/Harness/HarnessWorkerSource",
				devMode: "bundle",
			},
			workersDev: false,
			compatibility: { date: COMPATIBILITY_DATE, flags: ["global_fetch_strictly_public"] },
			observability: { enabled: true, logs: { enabled: true, invocationLogs: false } },
			codeUpdateStrategy: TURN_CODE_UPDATE_STRATEGY,
			env: { ...(yield* alternateCustomHarnessEnv), ...ai.env },
		}
	}),
	alternateHarnessRoutes.pipe(Effect.provide(DurableHarnessSessionLive)),
)
