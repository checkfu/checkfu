import type { TurnToken } from "./WorkspaceShapes.ts"

export type { TurnToken } from "./WorkspaceShapes.ts"

export interface FencedTurn {
	readonly turn: number
	readonly interrupted?: true
}

export interface FenceStore {
	readonly get: () => FencedTurn | undefined
	readonly put: (turn: FencedTurn) => void
}

export type WorkspaceTaskId =
	| number
	| `script:${string}`
	| `tool-result:${number}`
	| `native-step:${string}`

export interface RunTaskOptions {
	/**
	 * Detaches the caller on `caller` abort without aborting the underlying task. Explicit
	 * `stopTask`, `interrupt`, newer turns, and `stop` still abort the task.
	 */
	readonly detachOnCallerAbort?: boolean
}

const taskKey = (token: TurnToken, taskId: WorkspaceTaskId): string => `${token.turn}:${taskId}`

const detachOnAbort = <A>(
	ended: Promise<A | undefined>,
	caller: AbortSignal,
): Promise<A | undefined> => {
	ended.catch(() => undefined)
	return new Promise<A | undefined>((resolve, reject) => {
		if (caller.aborted) {
			resolve(undefined)
			return
		}
		const onAbort = () => {
			resolve(undefined)
		}
		caller.addEventListener("abort", onAbort, { once: true })
		ended.then(
			(value) => {
				caller.removeEventListener("abort", onAbort)
				resolve(value)
			},
			(error: unknown) => {
				caller.removeEventListener("abort", onAbort)
				if (!caller.aborted) {
					reject(error)
				}
			},
		)
	})
}

export const makeTurnFence = <TaskResult = never>(store: FenceStore) => {
	const running = new Set<Promise<unknown>>()
	const tasks = new Map<
		string,
		{ readonly controller: AbortController; readonly ended: Promise<TaskResult | undefined> }
	>()
	let scope = new AbortController()
	const isNewer = (token: TurnToken): boolean => {
		const newest = store.get()
		return newest === undefined || token.turn > newest.turn
	}
	const admits = (token: TurnToken): boolean => {
		const newest = store.get()
		return (
			newest === undefined ||
			token.turn > newest.turn ||
			(token.turn === newest.turn && newest.interrupted !== true)
		)
	}
	const advance = (token: TurnToken): void => {
		if (isNewer(token)) {
			scope.abort()
			scope = new AbortController()
			store.put({ turn: token.turn })
		}
	}
	const drain = async (): Promise<void> => {
		await Promise.allSettled(running)
	}
	const track = async <A>(work: (signal: AbortSignal) => Promise<A>): Promise<A> => {
		const done = work(scope.signal)
		running.add(done)
		try {
			return await done
		} finally {
			running.delete(done)
		}
	}
	const run = async <A>(
		token: TurnToken,
		work: (signal: AbortSignal) => Promise<A>,
	): Promise<A | undefined> => {
		if (!admits(token)) {
			return undefined
		}
		advance(token)
		return track(work)
	}
	const isInterrupted = (token: TurnToken): boolean => {
		const newest = store.get()
		return newest?.interrupted === true && newest.turn === token.turn
	}
	return {
		enter: async (token: TurnToken): Promise<boolean> => {
			if (!admits(token)) {
				return false
			}
			advance(token)
			await drain()
			return admits(token)
		},
		interrupt: (token: TurnToken): void => {
			if (isNewer(token) || store.get()?.turn === token.turn) {
				store.put({ turn: token.turn, interrupted: true })
				scope.abort()
				scope = new AbortController()
			}
		},
		run,
		/**
		 * Runs the work that saves a turn's end. An interrupted turn still saves what its calls wrote,
		 * once they have stopped; a newer turn or `stop` aborts the save.
		 */
		save: async <A>(
			token: TurnToken,
			work: (signal: AbortSignal) => Promise<A>,
		): Promise<A | undefined> => {
			if (!isInterrupted(token)) {
				return run(token, work)
			}
			await drain()
			return isInterrupted(token) ? track(work) : undefined
		},
		runTask: (
			token: TurnToken,
			taskId: WorkspaceTaskId,
			caller: AbortSignal,
			work: (signal: AbortSignal, turn: AbortSignal) => Promise<TaskResult>,
			options?: RunTaskOptions,
		): Promise<TaskResult | undefined> => {
			if (caller.aborted || !admits(token)) {
				return Promise.resolve(undefined)
			}
			const detach = options?.detachOnCallerAbort === true
			const key = taskKey(token, taskId)
			const existing = tasks.get(key)
			if (existing !== undefined) {
				return detach ? detachOnAbort(existing.ended, caller) : existing.ended
			}
			const controller = new AbortController()
			const ended = run(token, (turn) =>
				Promise.resolve().then(() => {
					const signal = detach
						? AbortSignal.any([controller.signal, turn])
						: AbortSignal.any([caller, controller.signal, turn])
					return signal.aborted ? undefined : work(signal, turn)
				}),
			).finally(() => {
				if (tasks.get(key)?.ended === ended) {
					tasks.delete(key)
				}
			})
			tasks.set(key, { controller, ended })
			return detach ? detachOnAbort(ended, caller) : ended
		},
		joinTask: async (
			token: TurnToken,
			taskId: WorkspaceTaskId,
			caller: AbortSignal,
			options?: RunTaskOptions,
		): Promise<
			{ readonly joined: true; readonly value: TaskResult | undefined } | { readonly joined: false }
		> => {
			if (caller.aborted || !admits(token)) {
				return { joined: false }
			}
			const existing = tasks.get(taskKey(token, taskId))
			if (existing === undefined) {
				return { joined: false }
			}
			const detach = options?.detachOnCallerAbort === true
			const value = await (detach ? detachOnAbort(existing.ended, caller) : existing.ended)
			return { joined: true, value }
		},
		stopTask: async (token: TurnToken, taskId: WorkspaceTaskId): Promise<void> => {
			const task = tasks.get(taskKey(token, taskId))
			task?.controller.abort()
			await task?.ended.catch(() => undefined)
		},
		stop: (): void => {
			scope.abort()
		},
		drain,
	}
}
