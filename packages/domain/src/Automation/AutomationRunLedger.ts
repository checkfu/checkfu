interface Ledger {
	readonly runs: number
	readonly reported: number
	readonly routed?: number
	readonly pending_runs?: ReadonlyArray<number>
	readonly routed_runs?: ReadonlyArray<number>
}

export const pendingRun = (state: Ledger, run: number): boolean =>
	state.reported < state.runs &&
	run > 0 &&
	run <= state.runs &&
	(state.pending_runs === undefined ? run > state.reported : state.pending_runs.includes(run))

export const pendingRuns = (state: Ledger): ReadonlyArray<number> =>
	state.pending_runs ??
	Array.from({ length: state.runs - state.reported }, (_, index) => state.reported + index + 1)

const routeClaims = (state: Ledger): ReadonlyArray<number> =>
	state.routed_runs ??
	(state.routed !== undefined && pendingRun(state, state.routed) ? [state.routed] : [])

export const canRouteRun = (state: Ledger, run: number): boolean =>
	pendingRun(state, run) && !routeClaims(state).includes(run)

export const claimRunRoute = <S extends Ledger>(state: S, run: number): S => ({
	...state,
	routed_runs: [...routeClaims(state), run],
})

export const admitPendingRun = <S extends Ledger>(state: S, run: number): S => ({
	...state,
	runs: run,
	...(state.pending_runs === undefined ? {} : { pending_runs: [...state.pending_runs, run] }),
})

export const settlePendingRun = <S extends Ledger>(state: S, run: number): S => ({
	...state,
	reported: state.reported + 1,
	...(state.routed_runs === undefined
		? {}
		: { routed_runs: state.routed_runs.filter((claim) => claim !== run) }),
	...(state.pending_runs === undefined && run === state.reported + 1
		? {}
		: { pending_runs: pendingRuns(state).filter((pending) => pending !== run) }),
})
