import type { RunGoalConfig } from "@checkfu/sdk/RunGoal"
import type { TurnOutput } from "@checkfu/pi/session-protocol"
import type * as Schema from "effect/Schema"

const isArray = (value: Schema.Json): value is Schema.JsonArray => Array.isArray(value)
const valueAt = (root: Schema.Json, path: ReadonlyArray<string>) => {
	let current: Schema.Json | undefined = root
	for (const key of path) {
		if (current === null || typeof current !== "object" || !Object.hasOwn(current, key)) {
			return undefined
		}
		if (isArray(current)) {
			if (!/^(0|[1-9][0-9]*)$/u.test(key)) {
				return undefined
			}
			current = current[Number(key)]
		} else {
			current = current[key]
		}
	}
	return current
}

/** Score each goal once against the event types and validated output of a settled turn. */
export const scoreRunGoals = (
	goals: ReadonlyArray<RunGoalConfig & { readonly id: string }>,
	events: ReadonlySet<string>,
	output: TurnOutput | undefined,
): Readonly<Record<string, boolean>> =>
	Object.fromEntries(
		goals.map(({ id, matcher }) => [
			id,
			matcher.type === "event"
				? events.has(matcher.event_type)
				: output?.status === "valid" && valueAt(output.value, matcher.path) === matcher.value,
		]),
	)
