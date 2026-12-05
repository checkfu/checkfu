import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"

export class ProofReceiptChanged extends Domain.Event("proof_receipt.changed", {
	count: Schema.Int,
}) {}

export class ChangeFromRecord extends Domain.Command("ChangeFromRecord", {
	input: { receipt_id: Schema.String, flags: Schema.Record(Schema.String, Schema.Boolean) },
	events: [ProofReceiptChanged],
}) {}

export class ChangeFromList extends Domain.Command("ChangeFromList", {
	input: { receipt_id: Schema.String, flags: Schema.Array(Schema.Boolean) },
	events: [ProofReceiptChanged],
}) {}

export class ChangeFromStatus extends Domain.Command("ChangeFromStatus", {
	input: { receipt_id: Schema.String, status: Schema.Int },
	events: [ProofReceiptChanged],
}) {}

export const recordRequestsChange = (flags: Readonly<Record<string, boolean>>) =>
	flags.refuse === true

export const listRequestsChange = (flags: ReadonlyArray<boolean>) => flags.includes(true)

export const statusRequestsChange = (status: number) => status !== 1

export class ProofReplayReceipt extends Domain.Aggregate("ProofReplayReceipt", {
	id: Schema.String,
	state: Schema.Struct({ count: Schema.Int }),
	initial: { count: 0 },
	keyOf: (command) => command.receipt_id,
	commands: [ChangeFromRecord, ChangeFromList, ChangeFromStatus],
	invariants: {
		CountNeverNegative: (state) => state.count >= 0,
	},
	decide: {
		ChangeFromRecord: (_, command) =>
			recordRequestsChange(command.flags) ? [new ProofReceiptChanged({ count: -1 })] : [],
		ChangeFromList: (_, command) =>
			listRequestsChange(command.flags) ? [new ProofReceiptChanged({ count: -1 })] : [],
		ChangeFromStatus: (_, command) =>
			command.status === 1 && statusRequestsChange(command.status)
				? [new ProofReceiptChanged({ count: -1 })]
				: [],
	},
	evolve: {
		"proof_receipt.changed": (_, event) => ({ count: event.count }),
	},
}) {}
