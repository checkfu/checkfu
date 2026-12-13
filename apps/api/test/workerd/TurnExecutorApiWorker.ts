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
		const emptyMounts = calledBy("harness")(Effect.succeed([])).pipe(
			Effect.provideService(RuntimeContext, runtime),
		)
		return ApiWorker.of({
			...api,
			// These executor contracts call the harness directly with fixture conversations.
			artifactMounts: (sessionId) =>
				sessionId.startsWith("sess_contract-") ? emptyMounts : api.artifactMounts(sessionId),
			memoryMounts: (sessionId) =>
				sessionId.startsWith("sess_contract-") ? emptyMounts : api.memoryMounts(sessionId),
		})
	}),
)
