import * as Cloudflare from "@alchemy.run/cloudflare"
import type * as Effect from "effect/Effect"
import type { ModelUsage } from "@checkfu/domain/Session/SessionTypes"
import type { HarnessActionAnswer, HarnessTurnOutcome, HarnessTurnRequest } from "./TurnContract.ts"

export type AlternateHarnessShape = {
	readonly runTurn: (
		session: string,
		request: HarnessTurnRequest,
	) => Effect.Effect<HarnessTurnOutcome>
	readonly recoverTurn: (
		session: string,
		operation: string,
		segment?: number,
	) => Effect.Effect<HarnessTurnOutcome | null>
	readonly abortTurn: (session: string, operation: string) => Effect.Effect<boolean>
	readonly closeUnsubmittedTurn: (session: string, operation: string) => Effect.Effect<boolean>
	readonly pauseUsage: (
		session: string,
		operation: string,
		pause: string,
		segment?: number,
	) => Effect.Effect<ModelUsage>
	readonly answerCall: (
		session: string,
		toolUseId: string,
		answer: typeof HarnessActionAnswer.Type,
	) => Effect.Effect<"delivered" | "gone">
}

export class AlternateHarnessWorker extends Cloudflare.Worker<
	AlternateHarnessWorker,
	AlternateHarnessShape
>()("AlternateHarnessWorker") {}
