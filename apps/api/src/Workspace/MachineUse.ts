import { MachineTime } from "@checkfu/pi/session-protocol"
import { MachineUseReason } from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"

const MACHINE_USES = "machine-uses"
const REPORTED_AT = "machine-uses-reported-at"
export const MACHINE_USE_KEYS = [MACHINE_USES, REPORTED_AT]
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
		const next = (options.kv.get<number>(REPORTED_AT) ?? 0) + MACHINE_USE_REPORT_MS
		options.reportAfter(use.reason === "request" ? Math.max(0, next - options.now()) : 0)
		// Only requests are joined, since a client may poll. Any other use says when it ran.
		const open =
			use.reason === "request"
				? uses.find(
						({ reason, turn, sending }) =>
							reason === "request" && turn === use.turn && sending === undefined,
					)
				: undefined
		if (open === undefined) {
			options.kv.put(MACHINE_USES, [...uses, { id: options.newId(), ...use }])
			return
		}
		const startedAt = Math.min(
			Date.parse(open.machine.started_at),
			Date.parse(use.machine.started_at),
		)
		const setup = (open.machine.setup_ms ?? 0) + (use.machine.setup_ms ?? 0)
		const merged: StoredUse = {
			...open,
			machine: {
				started_at: new Date(startedAt).toISOString(),
				// Requests may run side by side: together they use no more time than has passed.
				duration_ms: Math.min(
					open.machine.duration_ms + use.machine.duration_ms,
					options.now() - startedAt,
				),
				...(setup > 0 ? { setup_ms: setup } : {}),
			},
		}
		options.kv.put(
			MACHINE_USES,
			uses.map((other) => (other.id === open.id ? merged : other)),
		)
	}
	/** Records every stored use; one that fails keeps its id for the next try and holds up no other. */
	const report = async (): Promise<void> => {
		const sending = stored().map((use) => ({ ...use, sending: true as const }))
		options.kv.put(MACHINE_USES, sending)
		options.kv.put(REPORTED_AT, options.now())
		const failed: Array<Promise<void>> = []
		for (const { sending: _, ...use } of sending) {
			const recorded = options.record(use)
			const [outcome] = await Promise.allSettled([recorded])
			if (outcome.status === "rejected") {
				failed.push(recorded)
				continue
			}
			options.kv.put(
				MACHINE_USES,
				stored().filter(({ id }) => id !== use.id),
			)
		}
		await Promise.all(failed)
	}
	return { add, report }
}

interface Stretch {
	readonly from: number
	readonly to: number
}

/** What is kept of an awake machine, from the first work in it until it sleeps. */
export interface AwakeMachine {
	/** When work in it last began or ended. Looking at it is not work. */
	readonly workedAt: number
	/** Up to when the time of its background processes is reported. */
	readonly reportedTo: number
	/** Whether a process may have run since then: one was started, or was still running then. */
	readonly processes: "none" | "started" | "running"
	/** Longer work since then, which its own event or tool result reports. */
	readonly work: ReadonlyArray<Stretch>
}

/** Work shorter than this may be reported twice when a process runs beside it. */
export const COUNTED_WORK_MS = 10_000

/** When background processes ran after `reportedTo`, beside the longer work that is reported by itself. */
export const unreportedStretches = (
	ran: ReadonlyArray<Stretch>,
	{ reportedTo, work }: Pick<AwakeMachine, "reportedTo" | "work">,
	now: number,
): ReadonlyArray<Stretch> => {
	const byStart = (a: Stretch, b: Stretch) => a.from - b.from
	const merged: Array<Stretch> = []
	for (const { from, to } of ran.toSorted(byStart)) {
		const next = { from: Math.max(from, reportedTo), to: Math.min(to, now) }
		const last = merged.at(-1)
		if (next.to <= next.from) {
			continue
		}
		if (last !== undefined && next.from <= last.to) {
			merged[merged.length - 1] = { from: last.from, to: Math.max(last.to, next.to) }
		} else {
			merged.push(next)
		}
	}
	return work.reduce<ReadonlyArray<Stretch>>(
		(left, covered) =>
			left.flatMap(({ from, to }) =>
				[
					{ from, to: Math.min(to, covered.from) },
					{ from: Math.max(from, covered.to), to },
				].filter((part) => part.to > part.from),
			),
		merged,
	)
}
