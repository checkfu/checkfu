import * as Effect from "effect/Effect"
import {
	decodePersistedMountState,
	encodePersistedMountState,
	encodePlacingState,
	hasMaterializedMounts,
	materializeSandboxMounts,
	mountsLeftOut,
	namedUpTo,
	syncMemoryMountsBack,
} from "./MountMaterializer.ts"
import type {
	MemorySyncReport,
	MemoryWriteBackPort,
	SandboxMountPlanInput,
	SandboxMountSnapshot,
	UnsavedMemory,
} from "./MountMaterializer.ts"
import type { InSandbox } from "./SandboxMount.ts"

const MOUNT_STATE = "mount-state"
/** Why changes were not saved that the machine no longer has, until a command's result says so. */
const LOST_CHANGES = "memory-not-saved"
export const MEMORY_UNREAD = "What changed in /mnt/memory since the last command could not be read."
const REPLACED =
	"The machine was replaced. Any change made in /mnt/memory after the last save went with it."
const KEPT =
	"The mounted folders were left as they are for this command. The next one saves the changes again, then refreshes the folders."

const outdatedNote = (paths: ReadonlyArray<string>) =>
	`Changed or removed in the store, so replaced or removed here: ${namedUpTo(paths).join(", ")}. A process that already had such a file open still writes to the old one, which is not saved.`

const asideNote = ([store, folder]: readonly [store: string, folder: string]) =>
	`The session no longer has the memory store that the files in /mnt/memory/${store} came from. The folder with the unsaved changes is now ${folder}, until the machine stops.`

export interface MountStateStore {
	readonly get: <A>(key: string) => A | undefined
	readonly put: (key: string, value: unknown) => void
	readonly delete: (key: string) => boolean | void
}

type MemorySaved = Pick<MemorySyncReport, "notSaved" | "unanswered">

const NOTHING_UNSAVED: UnsavedMemory = { files: [], stores: [] }

const writable = (snapshot: SandboxMountSnapshot | undefined) =>
	snapshot?.memoryStores.some((store) => store.access === "read_write") === true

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
	/** Whether a background process may be running in the machine. */
	readonly processes: () => boolean
}) => {
	const { kv } = options
	const state = () => decodePersistedMountState(kv.get<unknown>(MOUNT_STATE))
	const write = (
		materialized: boolean,
		snapshot?: SandboxMountSnapshot,
		machine?: string,
	): void => {
		if (materialized || (snapshot?.memoryStores.length ?? 0) > 0) {
			kv.put(MOUNT_STATE, encodePersistedMountState(materialized, snapshot, machine))
		} else {
			kv.delete(MOUNT_STATE)
		}
	}
	let users = 0
	/** What the last command's result said was not saved. */
	let told: ReadonlyArray<string> = []
	const notTold = (reasons: ReadonlyArray<string>) =>
		reasons.filter((reason) => !told.includes(reason))
	const lostChanges = () => kv.get<ReadonlyArray<string>>(LOST_CHANGES) ?? []
	const setLostChanges = (reasons: ReadonlyArray<string>): void => {
		if (reasons.length > 0) {
			kv.put(LOST_CHANGES, [...new Set(reasons)])
		} else {
			kv.delete(LOST_CHANGES)
		}
	}
	let leftOut: ReadonlyArray<string> = []
	const leftOutTold = new Set<string>()
	/** Whether the last refresh was left out because the folders held changes that may still be saved. */
	let keptOnce = false
	let last: Promise<unknown> = Promise.resolve()
	const inTurn = <A>(work: () => Promise<A>): Promise<A> => {
		const next = last.then(work)
		last = next.catch(() => undefined)
		return next
	}

	const saveMemory = async (
		signal: AbortSignal | undefined,
	): Promise<MemorySaved & { readonly unsaved: UnsavedMemory }> => {
		const { snapshot, machine } = state()
		if (snapshot === undefined || !writable(snapshot) || !options.engaged()) {
			return { notSaved: [], unanswered: false, unsaved: NOTHING_UNSAVED }
		}
		const report = await options.inMachine(
			(sandbox) =>
				machine === undefined || machine === sandbox.incarnation
					? syncMemoryMountsBack(sandbox, snapshot, options.memory)
					: Effect.succeed(null),
			signal,
			{ internal: true, passive: true },
		)
		if (report === null) {
			// The machine that had these files is gone. What the new one lacks was not removed.
			kv.delete(MOUNT_STATE)
			setLostChanges([...lostChanges(), REPLACED])
			return { notSaved: [], unanswered: false, unsaved: NOTHING_UNSAVED }
		}
		write(state().materialized, report.nextSnapshot, machine)
		if (!report.unanswered) {
			keptOnce = false
		}
		return report
	}

	const sameMachine = async (signal: AbortSignal): Promise<boolean> => {
		const { machine } = state()
		return (
			machine === undefined ||
			machine ===
				(await options.inMachine(({ incarnation }) => Effect.succeed(incarnation), signal, {
					internal: true,
					passive: true,
				}))
		)
	}

	const place = async (signal: AbortSignal): Promise<ReadonlyArray<string>> => {
		signal.throwIfAborted()
		// A process left running may have written memory since the last command saved it.
		const {
			notSaved,
			unanswered,
			unsaved: files,
		} = await saveMemory(signal).catch(async () => {
			signal.throwIfAborted()
			// Asked of a machine that is gone, the first try fails; the second finds the one after it.
			return (await sameMachine(signal))
				? {
						notSaved: [MEMORY_UNREAD],
						unanswered: true,
						unsaved: {
							files: [],
							stores: state().snapshot?.memoryStores.map(({ name }) => name) ?? [],
						},
					}
				: saveMemory(signal)
		})
		const unsaved = notTold(notSaved)
		// Once only: a folder that can never be read, as when the agent took its own access away, is
		// put right by a refresh.
		if (unanswered && !keptOnce && (await sameMachine(signal))) {
			keptOnce = true
			return [...unsaved, KEPT]
		}
		const plan = await options.load(signal)
		leftOut = mountsLeftOut(plan)
		const hasAny = hasMaterializedMounts(plan)
		const { materialized, snapshot, before } = state()
		if (!hasAny && !materialized) {
			return unsaved
		}
		await options.setUp(signal)
		signal.throwIfAborted()
		setLostChanges([...lostChanges(), ...unsaved])
		// Until every file is written again, a missing one is not a memory someone removed.
		kv.put(MOUNT_STATE, encodePlacingState(snapshot ?? before))
		const placed = await options.inMachine(
			(sandbox) =>
				Effect.map(
					materializeSandboxMounts(
						sandbox,
						{ ...plan, ...(materialized ? { cleanMissing: true } : {}) },
						{
							snapshot: snapshot ?? before,
							halfPlaced: snapshot === undefined,
							unsaved: files,
						},
					),
					(mounts) => ({ mounts, machine: sandbox.incarnation }),
				),
			signal,
			{ internal: true },
		)
		write(hasAny, placed.mounts, placed.machine)
		const { outdated, aside } = placed.mounts
		setLostChanges([...lostChanges(), ...aside.map(asideNote)])
		if (outdated.length > 0 && options.processes()) {
			setLostChanges([...lostChanges(), outdatedNote(outdated)])
		}
		return []
	}

	/**
	 * Places the mounts before a command. Commands beside it keep the folders as they are, unless
	 * they wait for a machine that is gone and this one has not had its mounts.
	 */
	const prepare = async (signal: AbortSignal): Promise<ReadonlyArray<string>> => {
		if (users > 0) {
			const { materialized, machine } = state()
			if (
				materialized &&
				machine !== undefined &&
				// Asked of a machine that is gone, the first try fails; the second finds the one after it.
				(await sameMachine(signal).catch(() => sameMachine(signal)))
			) {
				return []
			}
		}
		return place(signal)
	}

	/** Saves what changed in the machine's memory folders. */
	const save = (signal?: AbortSignal): Promise<MemorySaved> => inTurn(() => saveMemory(signal))

	return {
		save,
		/** What a save would have kept, had the machine not gone before it. */
		lost: (): MemorySaved => ({
			notSaved: writable(state().snapshot) ? [REPLACED] : [],
			unanswered: false,
		}),
		/** Saves after a command whose result tells the answer, so the next command does not repeat it. */
		saveAndTell: async (signal: AbortSignal): Promise<ReadonlyArray<string>> => {
			told = (await save(signal)).notSaved
			return told
		},
		/**
		 * Runs `work` with the mounts in place; it is told which earlier memory changes were not
		 * saved and which mounted files the machine lacks, and the next is told again when `work` fails.
		 */
		use: async <A>(
			signal: AbortSignal,
			work: (unsaved: ReadonlyArray<string>, leftOut: ReadonlyArray<string>) => Promise<A>,
		): Promise<A> => {
			const unsaved = await inTurn(async () => {
				const reasons = await prepare(signal)
				users += 1
				return [...new Set([...lostChanges(), ...reasons])]
			})
			try {
				const untold = leftOut.filter((path) => !leftOutTold.has(path))
				const answer = await work(unsaved, untold)
				setLostChanges(lostChanges().filter((reason) => !unsaved.includes(reason)))
				untold.forEach((path) => leftOutTold.add(path))
				return answer
			} finally {
				users -= 1
			}
		},
		/** Places the mounts for a process that outlives its call. The next command tells what was not saved. */
		ensure: (signal: AbortSignal): Promise<void> =>
			inTurn(async () => {
				const unsaved = await prepare(signal)
				setLostChanges([...lostChanges(), ...unsaved])
			}),
		/** The machine is gone, and its files with it; the next command is told what was not saved. */
		forget: (notSaved: ReadonlyArray<string> = []) => {
			kv.delete(MOUNT_STATE)
			setLostChanges([...lostChanges(), ...notTold(notSaved)])
			told = []
		},
	}
}
