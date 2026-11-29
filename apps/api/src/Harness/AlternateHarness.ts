import * as Cloudflare from "@alchemy.run/cloudflare"
import type * as Effect from "effect/Effect"
import type { PiTurnOutcome, PiTurnRequest } from "../Pi/PiTurn.ts"

export type AlternateHarnessShape = {
	readonly runTurn: (session: string, request: PiTurnRequest) => Effect.Effect<PiTurnOutcome>
	readonly recoverTurn: (session: string, operation: string) => Effect.Effect<PiTurnOutcome | null>
	readonly abortTurn: (session: string, operation: string) => Effect.Effect<boolean>
	readonly closeUnsubmittedTurn: (session: string, operation: string) => Effect.Effect<boolean>
}

export class AlternateHarnessWorker extends Cloudflare.Worker<
	AlternateHarnessWorker,
	AlternateHarnessShape
>()("AlternateHarnessWorker") {}
