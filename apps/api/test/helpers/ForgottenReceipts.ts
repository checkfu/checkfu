import * as Effect from "effect/Effect"
import type { SessionClient } from "../../src/Session/SessionClient.ts"

/** Sessions whose stored receipts are gone once `forget` is called, as they are after their 24 hours. */
export const forgottenReceipts = () => {
	let forgotten = false
	const wrapSessionClient = (client: SessionClient["Service"]): SessionClient["Service"] => ({
		forSession: (id) => {
			const session = client.forSession(id)
			return {
				...session,
				claimIdempotency: (input) =>
					forgotten
						? Effect.succeed({ status: "claimed" as const })
						: session.claimIdempotency(input),
			}
		},
	})
	return {
		forget: () => {
			forgotten = true
		},
		wrapSessionClient,
	}
}
