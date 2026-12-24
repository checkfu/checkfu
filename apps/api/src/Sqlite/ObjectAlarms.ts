import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Effect from "effect/Effect"
import { MetricWriter } from "../MetricWriter.ts"
import { isObjectUpdating } from "../Placement.ts"
import type { AlarmPlatformPort } from "./AlarmJobs.ts"
import { OUTBOX_STUCK_ATTEMPTS } from "./Outbox.ts"

/** A Durable Object's alarm, which logs and counts each failed job under the object's name. */
export const makeObjectAlarms = (object: string) =>
	Effect.gen(function* () {
		const { raw } = yield* Cloudflare.DurableObjectState
		const write = yield* MetricWriter
		const run = Effect.runPromiseWith(yield* Effect.context<never>())
		return {
			getAlarm: () => raw.storage.getAlarm(),
			setAlarm: (at) => raw.storage.setAlarm(at),
			deleteAlarm: () => raw.storage.deleteAlarm(),
			onFailure: (job, error, dropped) => {
				if (isObjectUpdating(error)) {
					return
				}
				const attempt = job.attempts + 1
				const outcome = dropped
					? "dropped"
					: attempt >= OUTBOX_STUCK_ATTEMPTS
						? "stuck"
						: "retrying"
				raw.waitUntil(
					run(
						Effect.logError(
							"Alarm job failed",
							{ object, job: job.kind, attempt, outcome },
							error,
						).pipe(
							Effect.andThen(
								write({
									indexes: ["alarm_job_failed"],
									blobs: ["alarm_job_failed", object, job.kind, outcome],
									doubles: [attempt],
								}),
							),
						),
					),
				)
			},
		} satisfies AlarmPlatformPort
	})
