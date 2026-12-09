import * as Cloudflare from "@alchemy.run/cloudflare"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Effect from "effect/Effect"
import { ApiWorker, calledBy } from "../../src/Api.ts"
import { apiWorkerImplementation, apiWorkerProps } from "../../src/ApiWorker.ts"

export default ApiWorker.make(
	Effect.map(apiWorkerProps, (props) => ({ ...props, main: import.meta.url })),
	Effect.gen(function* () {
		const api = yield* apiWorkerImplementation
		const runtime = yield* Cloudflare.Worker
		const accept = calledBy("harness")(Effect.succeed({ ok: true as const })).pipe(
			Effect.provideService(RuntimeContext, runtime),
		)
		const emptyMounts = calledBy("harness")(Effect.succeed([])).pipe(
			Effect.provideService(RuntimeContext, runtime),
		)
		return ApiWorker.of({
			...api,
			// These executor contracts call the harness directly with fixture conversations.
			// The application stack tests receipt admission and settlement on real Sessions.
			beginModelUsage: (input) =>
				input.session_id.startsWith("sess_contract-") ? accept : api.beginModelUsage(input),
			settleModelUsage: (input) =>
				input.session_id.startsWith("sess_contract-") ? accept : api.settleModelUsage(input),
			artifactMounts: (sessionId) =>
				sessionId.startsWith("sess_contract-") ? emptyMounts : api.artifactMounts(sessionId),
			memoryMounts: (sessionId) =>
				sessionId.startsWith("sess_contract-") ? emptyMounts : api.memoryMounts(sessionId),
		})
	}),
)
