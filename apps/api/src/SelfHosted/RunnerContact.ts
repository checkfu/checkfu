/** When a runner of the environment last called, or since when none has although one was asked for. */
interface Contact {
	readonly at: number
	readonly heard: boolean
}

/** That no runner calls any more; `seenAt` is its last call, or null when none is known. */
export interface RunnerSilence {
	readonly seenAt: number | null
}

const KEEP_EVERY_MS = 10_000

/** Follows the runners' calls. The last one is stored, since the object is gone soon after they stop. */
export const makeRunnerContact = (
	store: { readonly get: () => Contact | undefined; readonly put: (contact: Contact) => void },
	limitMs: number,
) => {
	let latest = store.get()
	let kept = latest
	const note = (contact: Contact): void => {
		latest = contact
		if (kept?.heard !== contact.heard || contact.at - kept.at >= KEEP_EVERY_MS) {
			store.put(contact)
			kept = contact
		}
	}
	return {
		heard: (at: number): void => note({ at, heard: true }),
		silence: (at: number): RunnerSilence | null => {
			if (latest === undefined) {
				note({ at, heard: false })
				return null
			}
			return at - latest.at > limitMs ? { seenAt: latest.heard ? latest.at : null } : null
		},
	}
}
