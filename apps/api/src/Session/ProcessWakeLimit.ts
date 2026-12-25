import * as Option from "effect/Option"
import * as Schema from "effect/Schema"

/** How many turns in a row the ends of processes start before the session waits for a message from someone. */
export const MAX_PROCESS_WAKES = 100

const decodeWakes = Schema.decodeUnknownOption(
	Schema.fromJsonString(Schema.Struct({ process_wakes: Schema.Finite })),
)

/**
 * Which turn in a row the end of a process starts, read from the events of the turn that started the process. A
 * message from anyone else in that turn begins the count again.
 */
export const nextProcessWake = (
	events: ReadonlyArray<{ readonly type: string; readonly payloadJson: string }>,
): number => {
	const wakes = events.flatMap(({ type, payloadJson }) =>
		type === "user.message"
			? [Option.getOrElse(decodeWakes(payloadJson), () => ({ process_wakes: 0 })).process_wakes]
			: [],
	)
	return wakes.length === 0 ? 1 : Math.min(...wakes) + 1
}
