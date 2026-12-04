type PendingRunEntry = number | { readonly first: number; readonly last: number }

interface Ledger {
	readonly runs: number
	readonly reported: number
	readonly routed?: number
	// Entries are ordered and disjoint, with inclusive endpoints for ranges.
	readonly pending_runs?: ReadonlyArray<PendingRunEntry>
	readonly routed_runs?: ReadonlyArray<number>
}

const firstRun = (entry: PendingRunEntry): number =>
	typeof entry === "number" ? entry : entry.first
const lastRun = (entry: PendingRunEntry): number => (typeof entry === "number" ? entry : entry.last)
const runRange = (first: number, last: number): PendingRunEntry =>
	first === last ? first : { first, last }

const pendingEntries = (state: Ledger): ReadonlyArray<PendingRunEntry> =>
	state.pending_runs ?? [runRange(state.reported + 1, state.runs)]

export const pendingRun = (state: Ledger, run: number): boolean =>
	state.reported < state.runs &&
	run > 0 &&
	run <= state.runs &&
	(state.pending_runs === undefined
		? run > state.reported
		: state.pending_runs.some((entry) => firstRun(entry) <= run && run <= lastRun(entry)))

export function* pendingRunNumbers(
	state: Ledger,
	after: number | undefined,
	order: "asc" | "desc",
): IterableIterator<number> {
	if (state.reported >= state.runs) {
		return
	}
	// Older snapshots may use singleton entries or omit the still-contiguous suffix.
	const entries = pendingEntries(state)
	let firstEntry = 0
	let end = entries.length
	if (after !== undefined) {
		while (firstEntry < end) {
			const middle = firstEntry + Math.floor((end - firstEntry) / 2)
			const entry = entries[middle]
			if (entry === undefined) {
				return
			}
			if (order === "asc" ? lastRun(entry) <= after : firstRun(entry) < after) {
				firstEntry = middle + 1
			} else {
				end = middle
			}
		}
	}
	if (order === "asc") {
		const start = after === undefined ? 1 : Math.floor(after) + 1
		for (let index = firstEntry; index < entries.length; index += 1) {
			const entry = entries[index]
			if (entry === undefined) {
				return
			}
			const last = lastRun(entry)
			for (let run = Math.max(firstRun(entry), start); run <= last; run += 1) {
				yield run
			}
		}
	} else {
		const start = after === undefined ? state.runs : Math.ceil(after) - 1
		for (
			let index = (after === undefined ? entries.length : firstEntry) - 1;
			index >= 0;
			index -= 1
		) {
			const entry = entries[index]
			if (entry === undefined) {
				return
			}
			const first = firstRun(entry)
			for (let run = Math.min(lastRun(entry), start); run >= first; run -= 1) {
				yield run
			}
		}
	}
}

const routeClaims = (state: Ledger): ReadonlyArray<number> =>
	state.routed_runs ??
	(state.routed !== undefined && pendingRun(state, state.routed) ? [state.routed] : [])

export const canRouteRun = (state: Ledger, run: number): boolean =>
	pendingRun(state, run) && !(state.routed_runs?.includes(run) ?? state.routed === run)

export const claimRunRoute = <S extends Ledger>(state: S, run: number): S => ({
	...state,
	routed_runs: [...routeClaims(state), run],
})

export const admitPendingRun = <S extends Ledger>(state: S, run: number): S => {
	const pending = state.pending_runs
	if (pending === undefined) {
		return { ...state, runs: run }
	}
	const tail = pending.at(-1)
	// Extend a contiguous tail only when its stored endpoints form a valid range.
	if (tail !== undefined) {
		const first = firstRun(tail)
		const last = lastRun(tail)
		if (first <= last && last === run - 1) {
			return { ...state, runs: run, pending_runs: [...pending.slice(0, -1), { first, last: run }] }
		}
	}
	return { ...state, runs: run, pending_runs: [...pending, run] }
}

const removePendingRun = (entry: PendingRunEntry, run: number): ReadonlyArray<PendingRunEntry> => {
	const first = firstRun(entry)
	const last = lastRun(entry)
	if (run < first || run > last) {
		return [entry]
	}
	return [
		...(run > first ? [runRange(first, run - 1)] : []),
		...(run < last ? [runRange(run + 1, last)] : []),
	]
}

export const settlePendingRun = <S extends Ledger>(state: S, run: number): S => ({
	...state,
	reported: state.reported + 1,
	...(state.routed_runs === undefined
		? {}
		: { routed_runs: state.routed_runs.filter((claim) => claim !== run) }),
	...(state.pending_runs === undefined && run === state.reported + 1
		? {}
		: {
				pending_runs: pendingEntries(state).flatMap((entry) => removePendingRun(entry, run)),
			}),
})
