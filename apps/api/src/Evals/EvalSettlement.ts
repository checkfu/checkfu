import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import type { SessionStore } from "../Session/SessionStore.ts"
import { outboxBackoffMs } from "../Sqlite/Outbox.ts"

/** How long a settled eval run asks a grader that cannot answer. Later only a read asks. */
const ASK_AGAIN_MS = 60 * 60 * 1000

/** Whether the outbox's next delivery of this settlement would come too late to ask again. */
export const isLastEvalTry = (
	item: { readonly queuedAt: number; readonly attempts: number },
	now: number,
): boolean => now + outboxBackoffMs(item.attempts + 1) - item.queuedAt >= ASK_AGAIN_MS

export interface SettledCase {
	readonly workspaceId: string
	readonly evalRunId: string
	readonly sessionId: string
	readonly lastTry: boolean
	/** The messages dropped from the queue, when that is what ended the case. */
	readonly dropped?: ReadonlyArray<string>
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
