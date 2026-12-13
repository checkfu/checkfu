import { AsyncLocalStorage } from "node:async_hooks"

const current = new AsyncLocalStorage<{
	readonly signal: AbortSignal
	readonly turn: AbortSignal | undefined
	readonly machine: { startedAt?: number; ms: number }
}>()

export const withCallSignal = <A>(
	signal: AbortSignal,
	work: () => Promise<A>,
	turn = current.getStore()?.turn,
): Promise<A> =>
	current.run({ signal, turn, machine: current.getStore()?.machine ?? { ms: 0 } }, work)

/** Adds an operation that ran in the machine to the tool call under way, if there is one. */
export const noteMachineTime = (startedAt: number, ms: number): void => {
	const machine = current.getStore()?.machine
	if (machine !== undefined) {
		machine.startedAt ??= startedAt
		machine.ms += ms
	}
}

/** Runs work whose time in the machine belongs to no tool call, such as the machine's setup. */
export const unmetered = <A>(work: () => Promise<A>): Promise<A> => {
	const store = current.getStore()
	return store === undefined ? work() : current.run({ ...store, machine: { ms: 0 } }, work)
}

/** When the call under way first ran in the machine and for how long in all, if it did. */
export const machineTime = (): { started_at: string; duration_ms: number } | undefined => {
	const machine = current.getStore()?.machine
	return machine?.startedAt === undefined
		? undefined
		: { started_at: new Date(machine.startedAt).toISOString(), duration_ms: machine.ms }
}

export const currentTurnSignal = (): AbortSignal | undefined => current.getStore()?.turn

export const callSignal = (signal?: AbortSignal): AbortSignal | undefined => {
	const call = current.getStore()?.signal
	return call === undefined || call === signal
		? signal
		: signal === undefined
			? call
			: AbortSignal.any([call, signal])
}

export const throwIfCallStopped = (): void => {
	current.getStore()?.signal.throwIfAborted()
}
