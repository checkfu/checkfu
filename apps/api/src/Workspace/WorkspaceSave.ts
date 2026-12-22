/** Where the save at the end of a turn stands: done, left to finish later, or given up. */
export type WorkspaceSave =
	| { readonly _tag: "Saved" }
	| { readonly _tag: "Pending"; readonly turn: number; readonly attempts: number }
	| { readonly _tag: "Failed"; readonly turn: number; readonly message: string }

/** How long the save at the end of a turn may take before it is left to finish later. */
export const TURN_SAVE_BUDGET_MS = 5000
/** How long a save finished later may take. */
export const PENDING_SAVE_BUDGET_MS = 60_000
/** How long after a save is left pending the next attempt runs. */
export const PENDING_SAVE_RETRY_MS = 5000
/** How many later attempts a pending save gets before it is recorded as failed. */
export const MAX_PENDING_SAVE_ATTEMPTS = 3

export interface WorkspaceSaveStore {
	readonly get: () => WorkspaceSave | undefined
	readonly put: (save: WorkspaceSave) => void
}

/** How one bounded save ended: done, out of time, or stopped by its caller. */
export type BoundedSave =
	| { readonly _tag: "Saved" }
	| { readonly _tag: "TimedOut" }
	| { readonly _tag: "Aborted" }

/** Runs a save within a budget; an error that is not the budget or the caller's abort is thrown. */
export const boundedSave = async (
	work: (signal: AbortSignal) => Promise<void>,
	budgetMs: number,
	outer: AbortSignal,
): Promise<BoundedSave> => {
	const bounded = new AbortController()
	let timedOut = false
	const onAbort = () => bounded.abort(outer.reason)
	outer.addEventListener("abort", onAbort, { once: true })
	const timer = setTimeout(() => {
		timedOut = true
		bounded.abort(new Error("Workspace checkpoint timed out."))
	}, budgetMs)
	try {
		await work(bounded.signal)
		return bounded.signal.aborted
			? timedOut
				? { _tag: "TimedOut" }
				: { _tag: "Aborted" }
			: { _tag: "Saved" }
	} catch (error: unknown) {
		if (!bounded.signal.aborted) {
			throw error
		}
		return timedOut ? { _tag: "TimedOut" } : { _tag: "Aborted" }
	} finally {
		clearTimeout(timer)
		outer.removeEventListener("abort", onAbort)
	}
}

export const checkpointSave = async (
	store: WorkspaceSaveStore,
	turn: number,
	work: (signal: AbortSignal) => Promise<void>,
	outer: AbortSignal,
	budgetMs = TURN_SAVE_BUDGET_MS,
): Promise<BoundedSave> => {
	const ended = await boundedSave(work, budgetMs, outer)
	if (ended._tag === "Saved") {
		store.put({ _tag: "Saved" })
	} else if (ended._tag === "TimedOut") {
		store.put({ _tag: "Pending", turn, attempts: 0 })
	}
	return ended
}

/** What finishing a pending save asks of its caller next. */
export type PendingSaveStep =
	| { readonly _tag: "Done"; readonly save: WorkspaceSave }
	| { readonly _tag: "RetryLater" }

/** Tries a pending save once more with the longer budget, and records where it then stands. */
export const finishPendingSave = async (
	store: WorkspaceSaveStore,
	work: (signal: AbortSignal) => Promise<void>,
	outer: AbortSignal,
): Promise<PendingSaveStep> => {
	const pending = store.get()
	if (pending?._tag !== "Pending") {
		return { _tag: "Done", save: pending ?? { _tag: "Saved" } }
	}
	const ended = await boundedSave(work, PENDING_SAVE_BUDGET_MS, outer).catch((error: unknown) => ({
		_tag: "Error" as const,
		message: String(error),
	}))
	if (ended._tag === "Saved") {
		store.put({ _tag: "Saved" })
		return { _tag: "Done", save: { _tag: "Saved" } }
	}
	if (ended._tag === "Aborted") {
		return { _tag: "RetryLater" }
	}
	const attempts = pending.attempts + 1
	if (attempts >= MAX_PENDING_SAVE_ATTEMPTS) {
		const failed: WorkspaceSave = {
			_tag: "Failed",
			turn: pending.turn,
			message:
				ended._tag === "TimedOut"
					? `The workspace save did not finish within ${PENDING_SAVE_BUDGET_MS} ms.`
					: ended.message,
		}
		store.put(failed)
		return { _tag: "Done", save: failed }
	}
	store.put({ ...pending, attempts })
	return { _tag: "RetryLater" }
}
