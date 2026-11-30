import type { ModelUsage } from "@checkfu/domain/Session/SessionTypes"
import type { AgentHarness } from "@checkfu/sdk/Schemas"
import type { PiTurnOutcome, PiTurnRequest } from "../Pi/PiTurn.ts"

export type AlternateHarness = Exclude<AgentHarness, "pi">

export type HarnessParkedOutcome = Extract<PiTurnOutcome, { readonly ok: "paused" }> & {
	readonly model_usage?: ModelUsage
}

export type HarnessTurnOutcome =
	| Exclude<PiTurnOutcome, { readonly ok: "paused" }>
	| HarnessParkedOutcome

export interface HarnessTurnDriver {
	/** By default, settlement reports usage since its preceding settlement. */
	readonly usageIsSegmentTotal?: true
	readonly submit: (request: PiTurnRequest, signal: AbortSignal) => Promise<void>
	readonly settle: (
		request: PiTurnRequest,
		signal: AbortSignal,
		segment?: number,
	) => Promise<HarnessTurnOutcome | null>
	readonly abort: (operationId: string) => Promise<boolean>
	readonly alarm: () => Promise<void>
}

export const interruptedTurn = {
	ok: false,
	error: { _tag: "TurnInterrupted" },
} as const satisfies PiTurnOutcome

export const failedHarnessTurn = (
	error_type: string,
	message: string,
	terminal = false,
	model_usage?: ModelUsage,
): PiTurnOutcome => ({
	ok: false,
	error: {
		_tag: "TurnFailed",
		error_type,
		message,
		terminal,
		...(model_usage === undefined ? {} : { model_usage }),
	},
})

export const nativeOperationId = (operationId: string): string => operationId.replace(":", "-")
