import { SessionId } from "@checkfu/domain/Session/Session.id"
import { makeModelUsageRecorder } from "@checkfu/harnesses/usage"
import * as Effect from "effect/Effect"
import type { ApiShape } from "../Api.ts"

const inCheckfuSession = <Usage extends { readonly session_id: string }>(usage: Usage) => ({
	...usage,
	session_id: SessionId.make(usage.session_id),
})

export const recordHarnessUsage = (
	api: Pick<ApiShape, "beginModelUsage" | "settleModelUsage">,
	run: typeof Effect.runPromise,
) =>
	makeModelUsageRecorder({
		begin: (input) =>
			run(api.beginModelUsage(inCheckfuSession(input)).pipe(Effect.retry({ times: 2 }))),
		settle: (input) =>
			run(api.settleModelUsage(inCheckfuSession(input)).pipe(Effect.retry({ times: 2 }))),
	})
