import { AsyncLocalStorage } from "node:async_hooks"

/** One tool call's time in the machine: its operations, and the start and setup it waited for. */
interface CallMachineTime {
	startedAt?: number
	ms: number
	setupMs: number
}

const current = new AsyncLocalStorage<{
	readonly signal: AbortSignal
	readonly turn: AbortSignal | undefined
	readonly machine: CallMachineTime
}>()

export const withCallSignal = <A>(
	signal: AbortSignal,
	work: () => Promise<A>,
	turn = current.getStore()?.turn,
): Promise<A> =>
	current.run({ signal, turn, machine: current.getStore()?.machine ?? { ms: 0, setupMs: 0 } }, work)

/** Adds an operation that ran in the machine to the tool call under way, if there is one. */
export const noteMachineTime = (startedAt: number, ms: number): void => {
	const machine = current.getStore()?.machine
	if (machine !== undefined) {
		machine.startedAt ??= startedAt
		machine.ms += ms
	}
}

/** Adds the time the machine took to start or set up to the tool call that waited for it, if there is one. */
export const noteMachineSetup = (startedAt: number, ms: number): void => {
	const machine = current.getStore()?.machine
	if (machine !== undefined) {
		machine.startedAt ??= startedAt
		machine.setupMs += ms
	}
}

/** Runs the machine's setup: its time in the machine is the waiting call's setup, not its operations. */
export const asMachineSetup = async <A>(work: () => Promise<A>): Promise<A> => {
	const store = current.getStore()
	if (store === undefined) {
		return work()
	}
	const setup: CallMachineTime = { ms: 0, setupMs: 0 }
	try {
		return await current.run({ ...store, machine: setup }, work)
	} finally {
		if (setup.startedAt !== undefined) {
			noteMachineSetup(setup.startedAt, setup.ms + setup.setupMs)
		}
	}
}

/** When the call under way first used the machine, how long its operations ran, and how long it waited for the machine's start and setup. */
export const machineTime = ():
	| { started_at: string; duration_ms: number; setup_ms?: number }
	| undefined => {
	const machine = current.getStore()?.machine
	return machine?.startedAt === undefined
		? undefined
		: {
				started_at: new Date(machine.startedAt).toISOString(),
				duration_ms: machine.ms,
				...(machine.setupMs > 0 ? { setup_ms: machine.setupMs } : {}),
			}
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
