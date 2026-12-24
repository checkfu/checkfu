import { MachineTime } from "@checkfu/pi/session-protocol"
import { MachineUseReason } from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"

const MACHINE_USES = "machine-uses"
const REPORTED_AT = "machine-uses-reported-at"
/** A client polling a process reports at most this often; other uses are reported at once. */
export const MACHINE_USE_REPORT_MS = 60_000

export const MachineUse = Schema.Struct({
	id: Schema.String,
	turn: Schema.Finite,
	reason: MachineUseReason,
	machine: MachineTime,
})
export type MachineUse = typeof MachineUse.Type
type StoredUse = MachineUse & { readonly sending?: true }

/** Time the machine worked outside a tool call, kept until the session has recorded it. */
export const makeMachineUses = (options: {
	readonly kv: {
		readonly get: <A>(key: string) => A | undefined
		readonly put: (key: string, value: ReadonlyArray<StoredUse> | number) => void
	}
	readonly now: () => number
	readonly newId: () => string
	readonly record: (use: MachineUse) => Promise<void>
	readonly reportAfter: (ms: number) => void
}) => {
	const stored = () => options.kv.get<ReadonlyArray<StoredUse>>(MACHINE_USES) ?? []
	const add = (use: Omit<MachineUse, "id">): void => {
		if (use.machine.duration_ms + (use.machine.setup_ms ?? 0) === 0) {
			return
		}
		const uses = stored()
		const open = uses.find(
			({ reason, turn, sending }) =>
				reason === use.reason && turn === use.turn && sending === undefined,
		)
		if (open === undefined) {
			options.kv.put(MACHINE_USES, [...uses, { id: options.newId(), ...use }])
			const next = (options.kv.get<number>(REPORTED_AT) ?? 0) + MACHINE_USE_REPORT_MS
			options.reportAfter(use.reason === "request" ? Math.max(0, next - options.now()) : 0)
			return
		}
		const setup = (open.machine.setup_ms ?? 0) + (use.machine.setup_ms ?? 0)
		const merged: StoredUse = {
			...open,
			machine: {
				started_at: open.machine.started_at,
				duration_ms: open.machine.duration_ms + use.machine.duration_ms,
				...(setup > 0 ? { setup_ms: setup } : {}),
			},
		}
		options.kv.put(
			MACHINE_USES,
			uses.map((other) => (other.id === open.id ? merged : other)),
		)
	}
	/** Records every stored use; one that fails keeps its id and is tried again. */
	const report = async (): Promise<void> => {
		const sending = stored().map((use) => ({ ...use, sending: true as const }))
		options.kv.put(MACHINE_USES, sending)
		options.kv.put(REPORTED_AT, options.now())
		try {
			for (const { sending: _, ...use } of sending) {
				await options.record(use)
				options.kv.put(
					MACHINE_USES,
					stored().filter(({ id }) => id !== use.id),
				)
			}
		} finally {
			if (stored().length > 0) {
				options.reportAfter(MACHINE_USE_REPORT_MS)
			}
		}
	}
	return { add, report }
}
