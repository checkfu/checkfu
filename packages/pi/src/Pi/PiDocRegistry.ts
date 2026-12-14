import { BuiltinTools } from "../Protocol/BuiltinTools.ts"
import { ModelUsage, NonNegativeInt } from "../Protocol/SessionFields.ts"

import { defineDoc, defineDocFamily } from "@earendil-works/pi-durable"
import * as Schema from "effect/Schema"

/** Pairing of a Pi durable document token and its Effect schema for registry validation. */
export interface CheckfuPiDocSpec {
	readonly token: {
		readonly definition: {
			readonly kind: string
			readonly version: number
			readonly scope: "session" | "conversation" | "task"
			readonly history?: "latest" | "rewindable"
			readonly fork?: "asOf" | "current" | "initial"
			readonly family?: true
		}
	}
	readonly schema: ServiceFreeSchema
}

const ACTIVE_USAGE_DOC_VERSION = 1 as const
const UsageCounters = Schema.Struct({
	input_tokens: NonNegativeInt,
	output_tokens: NonNegativeInt,
	cache_read_input_tokens: NonNegativeInt,
	cache_creation_input_tokens: NonNegativeInt,
	cache_creation_5m_input_tokens: NonNegativeInt,
	cache_creation_1h_input_tokens: NonNegativeInt,
})
/** Token usage counter totals tracked across an active turn. */
export type UsageCounters = typeof UsageCounters.Type

/** Schema for in-flight turn operation and cumulative token usage counters. */
export const ActiveUsageState = Schema.Struct({
	operation: Schema.NullOr(Schema.String),
	turn: NonNegativeInt,
	...UsageCounters.fields,
})
/** Decoded active usage state stored in the `ActiveUsage` document. */
export type ActiveUsageState = typeof ActiveUsageState.Type

const SETTLED_USAGE_DOC_VERSION = 1 as const
/** Schema for settled turn model usage persisted per operation. */
export const SettledUsageState = ModelUsage
/** Decoded settled model usage stored in `SettledUsage` documents. */
export type SettledUsageState = typeof SettledUsageState.Type

/** Session-scoped Pi document tracking the currently active turn and its token counters. */
export const ActiveUsage = defineDoc<ActiveUsageState>({
	kind: "checkfu.active-usage",
	version: ACTIVE_USAGE_DOC_VERSION,
	checkpointWhen: () => true,
	scope: "session",
	initial: (): ActiveUsageState => ({
		operation: null,
		turn: 0,
		input_tokens: 0,
		output_tokens: 0,
		cache_read_input_tokens: 0,
		cache_creation_input_tokens: 0,
		cache_creation_5m_input_tokens: 0,
		cache_creation_1h_input_tokens: 0,
	}),
})

/** Session-scoped Pi document family storing final settled usage keyed by operation ID. */
export const SettledUsage = defineDocFamily<SettledUsageState, SettledUsageState>({
	kind: "checkfu.settled-usage",
	version: SETTLED_USAGE_DOC_VERSION,
	checkpointWhen: () => true,
	scope: "session",
	family: true,
	initial: (usage: SettledUsageState): SettledUsageState => ({ ...usage }),
})

const PausedUsageState = Schema.Struct({
	usage: ModelUsage,
	watermark: UsageCounters,
	reportedTools: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
	reportedMcpErrors: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
})
type PausedUsageState = typeof PausedUsageState.Type

/** Session-scoped Pi document family checkpointing partial usage and reported tool/MCP IDs across pauses. */
export const PausedUsage = defineDocFamily<PausedUsageState, PausedUsageState>({
	kind: "checkfu.paused-usage",
	version: 1,
	checkpointWhen: () => true,
	scope: "session",
	family: true,
	initial: (receipt) => ({ ...receipt }),
})

const OperationTurnState = Schema.Struct({ turn: NonNegativeInt })
type OperationTurnState = typeof OperationTurnState.Type

/** Session-scoped Pi document family mapping an operation ID to its turn number. */
export const OperationTurn = defineDocFamily<OperationTurnState, number>({
	kind: "checkfu.operation-turn",
	version: 1,
	checkpointWhen: () => true,
	scope: "session",
	family: true,
	initial: (turn) => ({ turn }),
})

const TurnSteersState = Schema.Struct({
	steers: Schema.Array(Schema.String),
	late: Schema.Array(Schema.String),
})
type TurnSteersState = typeof TurnSteersState.Type

/**
 * Session-scoped Pi document family listing, by turn operation ID, the operations of the messages sent to steer that
 * turn while it ran: `steers` holds those the turn took in or may still take in, and `late` those that came after its
 * last model call, which the turn ended without answering.
 */
export const TurnSteers = defineDocFamily<{ steers: Array<string>; late: Array<string> }, null>({
	kind: "checkfu.turn-steers",
	version: 1,
	checkpointWhen: () => true,
	scope: "session",
	family: true,
	initial: () => ({ steers: [], late: [] }),
})

const SystemContextState = Schema.Struct({ text: Schema.String, updated_at: NonNegativeInt })
type SystemContextState = typeof SystemContextState.Type

/** Session-scoped Pi document storing the dynamic system context block and update timestamp. */
export const SessionSystemContext = defineDoc<SystemContextState>({
	kind: "checkfu.session-system-context",
	version: 1,
	checkpointWhen: () => true,
	scope: "session",
	initial: (): SystemContextState => ({ text: "", updated_at: 0 }),
})

const SubagentState = Schema.Struct({
	agent: Schema.String,
	builtins: Schema.optionalKey(BuiltinTools),
})
type SubagentState = typeof SubagentState.Type

/** Which listed agent a child conversation runs as; `agent` is empty for a copy of the delegating agent. */
export const SubagentDoc = defineDoc<SubagentState>({
	kind: "checkfu.subagent",
	version: 1,
	checkpointWhen: () => true,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: (): SubagentState => ({ agent: "" }),
})

const TurnOutputState = Schema.Struct({
	operation: Schema.String,
	/** The JSON Schema as JSON text; empty when the turn has none. */
	schema: Schema.String,
	retries: NonNegativeInt,
})
/** The output contract of the turn the root conversation runs; `operation` is empty when it has none. */
export type TurnOutputState = typeof TurnOutputState.Type

/** Session-scoped Pi document holding the output schema of the running turn and its correction rounds. */
export const TurnOutputDoc = defineDoc<TurnOutputState>({
	kind: "checkfu.turn-output",
	version: 1,
	checkpointWhen: () => true,
	scope: "session",
	initial: (): TurnOutputState => ({ operation: "", schema: "", retries: 0 }),
})

/** Frozen registry of all Checkfu custom Pi durable document definitions and schemas. */
export const CHECKFU_PI_DOCS: ReadonlyArray<CheckfuPiDocSpec> = Object.freeze([
	{ token: ActiveUsage, schema: ActiveUsageState },
	{ token: SettledUsage, schema: SettledUsageState },
	{ token: PausedUsage, schema: PausedUsageState },
	{ token: OperationTurn, schema: OperationTurnState },
	{ token: TurnSteers, schema: TurnSteersState },
	{ token: SessionSystemContext, schema: SystemContextState },
	{ token: SubagentDoc, schema: SubagentState },
	{ token: TurnOutputDoc, schema: TurnOutputState },
])

type ServiceFreeSchema = Schema.Top & {
	readonly DecodingServices: never
	readonly EncodingServices: never
}
