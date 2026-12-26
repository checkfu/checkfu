import { asThisTab } from "./signed-in-key.ts"

/** What a request that got no answer says. */
export const CONNECTION_LOST =
	"The connection was lost before Checkfu answered. Check your connection."

/** A browser reports a lost connection as a `TypeError` in words of its own. */
const send: typeof globalThis.fetch = async (input, init) => {
	try {
		return await globalThis.fetch(input, await asThisTab(init))
	} catch (error) {
		throw error instanceof TypeError
			? new Error(CONNECTION_LOST, {
					cause: error,
				})
			: error
	}
}

/** The reads that may ask a model, which costs money: eval runs are graded when they are read. */
const MAY_ASK_A_MODEL =
	/^[^?]*\/(eval_runs\/|eval_sets\/[^/?]+\/runs|instruction_suggestions|calibration)/u

/** Whether a read that failed is worth one more try. */
const isWorthRepeating = ({ status, headers }: Response, url: string): boolean =>
	status >= 500 &&
	headers.get("x-should-retry") !== "false" &&
	Number(headers.get("retry-after")) <= 2 &&
	!MAY_ASK_A_MODEL.test(url)

/** Sends a request, and a read that met a server error once more after half a second. */
export const dashboardFetch: typeof globalThis.fetch = async (input, init) => {
	const answer = await send(input, init)
	if ((init?.method ?? "GET") !== "GET" || !isWorthRepeating(answer, String(input))) {
		return answer
	}
	void answer.body?.cancel()
	await new Promise((resolve) => {
		setTimeout(resolve, 500)
	})
	init?.signal?.throwIfAborted()
	return send(input, init)
}
