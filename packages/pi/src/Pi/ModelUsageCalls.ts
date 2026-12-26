import {
	beginModelUsageInput,
	settleModelUsageInput,
	ModelSpendStopReason,
} from "../Protocol/UsageRpc.ts"
import * as Schema from "effect/Schema"

const Accepted = Schema.Struct({
	ok: Schema.Literal(true),
	/** Whether a spend cap holds the turn. A Session of an earlier release leaves it out, which counts as capped. */
	capped: Schema.optionalKey(Schema.Boolean),
})

/** RPC schema definitions for beginning and settling model usage against the spend ledger. */
export const ModelUsageCalls = {
	beginModelUsage: {
		args: Schema.Tuple([Schema.Struct(beginModelUsageInput)]),
		result: Schema.Union([
			Accepted,
			Schema.Struct({
				ok: Schema.Literal(false),
				stop_reason: Schema.optionalKey(ModelSpendStopReason),
				/** The session no longer runs the turn that asked. */
				turn_ended: Schema.optionalKey(Schema.Literal(true)),
			}),
		]),
	},
	settleModelUsage: {
		args: Schema.Tuple([Schema.Struct(settleModelUsageInput)]),
		result: Schema.Union([
			Schema.Struct({
				ok: Schema.Literal(true),
				/** Spend stopped the turn, so nothing more of it may run. */
				abortRunaway: Schema.optionalKey(Schema.Boolean),
			}),
			Schema.Struct({ ok: Schema.Literal(false) }),
		]),
	},
}

/** Tagged error raised when the spend ledger refuses a model call with a stop reason. */
export class ModelSpendRefused extends Schema.TaggedError<
	ModelSpendRefused,
	{ readonly brand: unique symbol }
>()("ModelSpendRefused", { reason: ModelSpendStopReason }) {}

/** Type guard testing whether a value is a `ModelSpendRefused` error. */
export const isModelSpendRefused = Schema.is(ModelSpendRefused)

/** Tagged error raised when the turn a model request belongs to is over. */
export class ModelTurnEnded extends Schema.TaggedError<
	ModelTurnEnded,
	{ readonly brand: unique symbol }
>()("ModelTurnEnded", {}) {
	override get message(): string {
		return "The model request's turn has ended."
	}
}

/** Tests whether an error says that the request's turn is over. */
export const isModelTurnEnded = Schema.is(ModelTurnEnded)

/** Tagged error raised when the ledger could not be asked, which says nothing about its answer. */
class ModelUsageUnreachable extends Schema.TaggedError<
	ModelUsageUnreachable,
	{ readonly brand: unique symbol }
>()("ModelUsageUnreachable", { cause: Schema.Unknown }) {}

/** Tests whether an error says that the ledger could not be asked. */
export const isModelUsageUnreachable: (error: unknown) => boolean = Schema.is(ModelUsageUnreachable)

const reach = <A>(asked: Promise<A>): Promise<A> =>
	asked.catch((error: unknown) => {
		throw new ModelUsageUnreachable({ cause: error })
	})

/** Request payload type for beginning a model usage entry. */
export type BeginUsageInput = (typeof ModelUsageCalls.beginModelUsage.args.Type)[0]
/** Request payload type for settling a completed model usage entry. */
export type SettleUsageInput = (typeof ModelUsageCalls.settleModelUsage.args.Type)[0]

/** Interface recording model request admission and settlement against a usage ledger. Named by the published type of `recordHarnessUsage`. @public */
export interface ModelUsageRecorder {
	/** Stops asking once `signal` aborts. Answers `capped` when a spend cap holds the turn. */
	readonly begin: (input: BeginUsageInput, signal?: AbortSignal) => Promise<"capped" | undefined>
	/** Answers `stopped` when spend stopped the turn. */
	readonly settle: (input: SettleUsageInput) => Promise<"stopped" | undefined>
}

/** Wraps raw begin/settle ledger calls into a `ModelUsageRecorder` that throws on refusal and on a lost ledger. */
export const makeModelUsageRecorder = (ledger: {
	readonly begin: (
		input: BeginUsageInput,
		signal?: AbortSignal,
	) => Promise<typeof ModelUsageCalls.beginModelUsage.result.Type>
	readonly settle: (
		input: SettleUsageInput,
	) => Promise<typeof ModelUsageCalls.settleModelUsage.result.Type>
}): ModelUsageRecorder => ({
	begin: async (input, signal) => {
		const receipt = await reach(ledger.begin(input, signal))
		if (!receipt.ok) {
			if (receipt.stop_reason !== undefined) {
				throw new ModelSpendRefused({ reason: receipt.stop_reason })
			}
			if (receipt.turn_ended === true) {
				throw new ModelTurnEnded()
			}
			throw new Error("Model usage admission refused.")
		}
		return receipt.capped === false ? undefined : "capped"
	},
	settle: async (input) => {
		const receipt = await reach(ledger.settle(input))
		if (!receipt.ok) {
			throw new Error("Model usage settlement refused.")
		}
		return receipt.abortRunaway === true ? "stopped" : undefined
	},
})
