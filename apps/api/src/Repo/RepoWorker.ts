import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Effect from "effect/Effect"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Layer from "effect/Layer"
import { COMPATIBILITY_DATE } from "../Compatibility.ts"
import { PlacedObjectHost } from "../PlacedDurableObjects.ts"
import { RepoLineageDO, RepoLineageDOLive } from "./RepoLineage.do.ts"

/**
 * Lean standalone Worker hosting RepoLineageDO (<300 KiB bundle closure).
 * Imports zero harness, LLM SDK, or legacy domain modules.
 */
export class RepoWorker extends Cloudflare.Worker<
	RepoWorker,
	Record<never, never>,
	RepoLineageDO
>()("RepoWorker") {}

export const REPO_WORKER_PROPS = {
	main: import.meta.url,
	workersDev: false,
	compatibility: {
		date: COMPATIBILITY_DATE,
		flags: ["global_fetch_strictly_public"],
	},
	observability: { enabled: true, issues: { enabled: true } },
} satisfies Cloudflare.WorkerProps

export const repoWorkerImplementation = Effect.gen(function* () {
	yield* RepoLineageDO
	return {
		fetch: Effect.succeed(HttpServerResponse.text("ok")),
	}
}).pipe(
	Effect.provide(
		RepoLineageDOLive.pipe(
			Layer.provide(Cloudflare.R2.ReadWriteBucketBinding),
			Layer.provide(PlacedObjectHost),
		),
	),
)

export default RepoWorker.make(REPO_WORKER_PROPS, repoWorkerImplementation)
