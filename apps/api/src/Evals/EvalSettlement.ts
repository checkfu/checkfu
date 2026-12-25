import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import type { SessionStore } from "../Session/SessionStore.ts"

export interface SettledCase {
	readonly workspaceId: string
	readonly evalRunId: string
	readonly sessionId: string
	readonly settledAt: number
	readonly getRunForEvent: SessionStore["getRunForEvent"]
}

type Finish = (input: SettledCase) => Effect.Effect<void>

// Session objects deliver the outbox before the API's session client can be wired back to them.
export const makeEvalSettlement = () => {
	let finish: Finish | undefined
	return {
		bind: (handler: Finish) => {
			finish = handler
		},
		deliver: (input: SettledCase) =>
			Effect.suspend(() =>
				finish === undefined
					? Effect.die(new Error("Eval settlement is not initialized."))
					: finish(input),
			),
	}
}
export class EvalSettlement extends Context.Service<
	EvalSettlement,
	ReturnType<typeof makeEvalSettlement>
>()("@checkfu/api/EvalSettlement") {}
