import {
	decodePersistedMountState,
	encodePersistedMountState,
	hasMaterializedMounts,
	materializeSandboxMounts,
	syncMemoryMountsBack,
} from "./MountMaterializer.ts"
import type {
	MemoryWriteBackPort,
	SandboxMountPlanInput,
	SandboxMountSnapshot,
} from "./MountMaterializer.ts"
import type { InSandbox } from "./SandboxMount.ts"

const MOUNT_STATE = "mount-state"

export interface MountStateStore {
	readonly get: <A>(key: string) => A | undefined
	readonly put: (key: string, value: unknown) => void
	readonly delete: (key: string) => boolean | void
}

/**
 * The session's mounts as files of its machine. Commands that run side by side share one copy: it
 * is written afresh only while no command uses it, and never while memory is being saved from it.
 */
export const makeMachineMounts = (options: {
	readonly kv: MountStateStore
	readonly load: (signal: AbortSignal) => Promise<SandboxMountPlanInput>
	readonly setUp: (signal: AbortSignal) => Promise<void>
	readonly engaged: () => boolean
	readonly inMachine: InSandbox
	readonly memory: MemoryWriteBackPort
}) => {
	const { kv } = options
	const state = () => decodePersistedMountState(kv.get<unknown>(MOUNT_STATE))
	const write = (materialized: boolean, snapshot?: SandboxMountSnapshot): void => {
		if (materialized || (snapshot?.memoryStores.length ?? 0) > 0) {
			kv.put(MOUNT_STATE, encodePersistedMountState(materialized, snapshot))
		} else {
			kv.delete(MOUNT_STATE)
		}
	}
	let users = 0
	let told: ReadonlyArray<string> = []
	let last: Promise<unknown> = Promise.resolve()
	const inTurn = <A>(work: () => Promise<A>): Promise<A> => {
		const next = last.then(work)
		last = next.catch(() => undefined)
		return next
	}

	const saveMemory = async (signal: AbortSignal | undefined): Promise<ReadonlyArray<string>> => {
		const { snapshot } = state()
		if (
			snapshot?.memoryStores.some((store) => store.access === "read_write") !== true ||
			!options.engaged()
		) {
			return []
		}
		const report = await options.inMachine(
			(sandbox) => syncMemoryMountsBack(sandbox, snapshot, options.memory),
			signal,
			{ internal: true, passive: true },
		)
		write(state().materialized, report.nextSnapshot)
		return report.notSaved
	}

	const place = async (signal: AbortSignal): Promise<ReadonlyArray<string>> => {
		signal.throwIfAborted()
		// A process left running may have written memory since the last command saved it.
		const unsaved = (
			await saveMemory(signal).catch(() => {
				signal.throwIfAborted()
				return ["What changed in /mnt/memory since the last command could not be read."]
			})
		).filter((reason) => !told.includes(reason))
		const plan = await options.load(signal)
		const hasAny = hasMaterializedMounts(plan)
		const { materialized } = state()
		if (!hasAny && !materialized) {
			return unsaved
		}
		await options.setUp(signal)
		signal.throwIfAborted()
		// Until every file is written again, a missing one is not a memory someone removed.
		write(true)
		const snapshot = await options.inMachine(
			(sandbox) =>
				materializeSandboxMounts(sandbox, {
					...plan,
					...(materialized ? { cleanMissing: true } : {}),
				}),
			signal,
			{ internal: true },
		)
		write(hasAny, snapshot)
		return unsaved
	}

	/** Saves what changed in the machine's memory folders, answering why each other file was not. */
	const save = async (signal?: AbortSignal): Promise<ReadonlyArray<string>> => {
		told = await inTurn(() => saveMemory(signal))
		return told
	}

	return {
		save,
		/** Runs `work` with the mounts in place; it is told which earlier memory changes were not saved. */
		use: async <A>(
			signal: AbortSignal,
			work: (unsaved: ReadonlyArray<string>) => Promise<A>,
		): Promise<A> => {
			const unsaved = await inTurn(async () => {
				const reasons = users === 0 ? await place(signal) : []
				users += 1
				return reasons
			})
			try {
				return await work(unsaved)
			} finally {
				users -= 1
			}
		},
		/** The machine is gone, and its files with it. */
		forget: () => {
			kv.delete(MOUNT_STATE)
		},
	}
}
