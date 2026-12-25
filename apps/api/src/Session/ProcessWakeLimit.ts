import * as Option from "effect/Option"
import * as Schema from "effect/Schema"

/** How many turns in a row the ends of processes start before the session waits for a message from someone. */
export const MAX_PROCESS_WAKES = 20

/** Said with the last of them. */
export const LAST_WAKE = `This is turn ${MAX_PROCESS_WAKES} in a row that a process started. The next process to end starts none until someone sends a message.`

const decodeWake = Schema.decodeUnknownOption(
	Schema.fromJsonString(Schema.Struct({ process_wakes: Schema.Finite })),
)

/** Whether a stored user.message is word that a process ended. */
export const isProcessWake = (payloadJson: string): boolean =>
	Option.isSome(decodeWake(payloadJson))
