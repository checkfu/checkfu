import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Clock from "effect/Clock"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import type { RunnerMounts } from "@checkfu/sdk/Schemas"
import { makeRunnerContact } from "./RunnerContact.ts"
import { DEFAULT_TIMINGS, makeWorkQueue } from "./WorkQueue.ts"
import type { WorkRequest, WorkResult } from "./WorkQueue.ts"

const CONTACT = "runner-contact"

export class EnvironmentWork extends Cloudflare.DurableObject<EnvironmentWork>()(
	"EnvironmentWork",
	Effect.map(Cloudflare.DurableObjectState, (state) =>
		Effect.map(makeWorkQueue(), (queue) => {
			const { kv } = state.raw.storage
			const contact = makeRunnerContact(
				{ get: () => kv.get(CONTACT), put: (value) => kv.put(CONTACT, value) },
				Duration.toMillis(DEFAULT_TIMINGS.runnerSilence),
			)
			const heard = Effect.map(Clock.currentTimeMillis, contact.heard)
			return {
				submit: (request: WorkRequest) => queue.submit(request),
				lease: (runner: string, capacity: number, waitMs: number, mounts?: RunnerMounts) =>
					Effect.andThen(heard, queue.lease(runner, capacity, waitMs, mounts)),
				runner: (session?: string) => queue.runner(session),
				silence: () => Effect.map(Clock.currentTimeMillis, contact.silence),
				heartbeat: (
					runner: string,
					leased: ReadonlyArray<string>,
					stopping?: boolean,
					notReceived?: ReadonlyArray<string>,
				) => Effect.andThen(heard, queue.heartbeat(runner, leased, stopping, notReceived)),
				leased: (item: string) => queue.leased(item),
				result: (runner: string, item: string, result: WorkResult) =>
					Effect.andThen(heard, queue.result(runner, item, result)),
			}
		}),
	),
) {}
