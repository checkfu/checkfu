import { makeModelUsageRecorder } from "@checkfu/cloudflare-harnesses/usage"
import * as Effect from "effect/Effect"
import type { ApiShape } from "../Api.ts"

export const recordHarnessUsage = (
	api: Pick<ApiShape, "beginModelUsage" | "settleModelUsage">,
	run: typeof Effect.runPromise,
) =>
	makeModelUsageRecorder({
		begin: (input) => run(api.beginModelUsage(input).pipe(Effect.retry({ times: 2 }))),
		settle: (input) => run(api.settleModelUsage(input).pipe(Effect.retry({ times: 2 }))),
	})
