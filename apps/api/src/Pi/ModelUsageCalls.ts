import {
	beginModelUsageInput,
	settleModelUsageInput,
} from "@checkfu/domain/Usage/RecordModelUsage.command"
import * as Schema from "effect/Schema"

const Receipt = Schema.Union([
	Schema.Struct({ ok: Schema.Literal(true) }),
	Schema.Struct({ ok: Schema.Literal(false) }),
])

export const ModelUsageCalls = {
	beginModelUsage: { args: Schema.Tuple([Schema.Struct(beginModelUsageInput)]), result: Receipt },
	settleModelUsage: { args: Schema.Tuple([Schema.Struct(settleModelUsageInput)]), result: Receipt },
}

export type BeginUsageInput = (typeof ModelUsageCalls.beginModelUsage.args.Type)[0]
export type SettleUsageInput = (typeof ModelUsageCalls.settleModelUsage.args.Type)[0]

export interface ModelUsageRecorder {
	readonly begin: (input: BeginUsageInput) => Promise<void>
	readonly settle: (input: SettleUsageInput) => Promise<void>
}
