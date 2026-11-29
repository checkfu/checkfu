import { AsyncLocalStorage } from "node:async_hooks"

const current = new AsyncLocalStorage<{
	readonly signal: AbortSignal
	readonly turn: AbortSignal | undefined
}>()

export const withCallSignal = <A>(
	signal: AbortSignal,
	work: () => Promise<A>,
	turn = current.getStore()?.turn,
): Promise<A> => current.run({ signal, turn }, work)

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
