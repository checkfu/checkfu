import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Effect from "effect/Effect"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Layer from "effect/Layer"
import {
	COMPATIBILITY_DATE,
	LEAN_BUILD_OUTPUT,
	LEAN_CODE_UPDATE_STRATEGY,
} from "../Compatibility.ts"
import { PlacedObjectHost } from "../PlacedDurableObjects.ts"
import { MetricWriterLive } from "../MetricWriter.ts"
import { RepoLineageDO, RepoLineageDOLive } from "./RepoLineage.do.ts"
import { RepoWorker } from "./RepoWorkerDef.ts"

export { RepoWorker }

/** Worker deployment properties for the lean `RepoWorker` hosting `RepoLineageDO`. */
export const REPO_WORKER_PROPS = {
	main: import.meta.url,
	build: { output: LEAN_BUILD_OUTPUT },
	workersDev: false,
	compatibility: {
		date: COMPATIBILITY_DATE,
		flags: ["global_fetch_strictly_public"],
	},
	codeUpdateStrategy: LEAN_CODE_UPDATE_STRATEGY,
	observability: { enabled: true, issues: { enabled: true } },
	dev: { port: 1343 },
} satisfies Cloudflare.WorkerProps

/** Runtime implementation for `RepoWorker`, binding `RepoLineageDO` and R2 storage. @public */
export const repoWorkerImplementation = Effect.gen(function* () {
	yield* RepoLineageDO
	return {
		fetch: Effect.succeed(HttpServerResponse.text("ok")),
	}
}).pipe(
	Effect.provide(
		RepoLineageDOLive.pipe(
			Layer.provide(Cloudflare.R2.ReadWriteBucketBinding),
			Layer.provide([PlacedObjectHost, MetricWriterLive]),
		),
	),
)

/** Default Worker entrypoint for `RepoWorker`. */
export default RepoWorker.make(REPO_WORKER_PROPS, repoWorkerImplementation)
