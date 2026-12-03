import { CheckfuFetchError } from "@checkfu/sdk/fetch"

interface Pending {
	readonly id: string
	readonly pending: true
}

const isPending = <T>(value: T | Pending): value is Pending =>
	typeof value === "object" && value !== null && "pending" in value && value.pending === true

const pause = () =>
	new Promise((resolve) => {
		setTimeout(resolve, 250)
	})

export class AcceptedReceipt extends Error {
	readonly _tag = "AcceptedReceipt"
	readonly id: string
	readonly check: () => Promise<boolean>

	constructor(id: string, check: () => Promise<boolean>, cause?: unknown) {
		super(`Change accepted for ${id}. It is not visible yet.`, { cause })
		this.id = id
		this.check = check
	}
}

export const settled = async <T>(
	retrieve: (id: string) => Promise<T>,
	result: NoInfer<T> | Pending,
	done: (resource: T) => boolean = () => true,
	onAccepted?: () => void,
	onReceiptVisible?: (resource: T) => void,
): Promise<T> => {
	onAccepted?.()
	if (!isPending(result)) {
		return result
	}
	const check = () =>
		retrieve(result.id).then((resource) => {
			const visible = done(resource)
			if (visible) {
				onReceiptVisible?.(resource)
			}
			return visible
		})
	let cause: unknown
	for (let attempt = 0; attempt <= 40; attempt++) {
		try {
			const resource = await retrieve(result.id)
			cause = undefined
			if (done(resource)) {
				return resource
			}
		} catch (error) {
			cause = error
			if (!(error instanceof CheckfuFetchError) || ![404, 503].includes(error.status)) {
				break
			}
		}
		if (attempt < 40) {
			await pause()
		}
	}
	throw new AcceptedReceipt(result.id, check, cause)
}
