import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Effect from "effect/Effect"
import type { RunnerMounts } from "@checkfu/sdk/Schemas"
import { makeWorkQueue } from "./WorkQueue.ts"
import type { WorkRequest, WorkResult } from "./WorkQueue.ts"

export class EnvironmentWork extends Cloudflare.DurableObject<EnvironmentWork>()(
	"EnvironmentWork",
	Effect.succeed(
		Effect.map(makeWorkQueue(), (queue) => ({
			submit: (request: WorkRequest) => queue.submit(request),
			lease: (runner: string, capacity: number, waitMs: number, mounts?: RunnerMounts) =>
				queue.lease(runner, capacity, waitMs, mounts),
			runner: (session?: string) => queue.runner(session),
			heartbeat: (runner: string, leased: ReadonlyArray<string>) => queue.heartbeat(runner, leased),
			leased: (item: string) => queue.leased(item),
			result: (runner: string, item: string, result: WorkResult) =>
				queue.result(runner, item, result),
		})),
	),
) {}
