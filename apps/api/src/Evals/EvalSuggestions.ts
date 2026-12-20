import { MAX_MESSAGE_TEXT_LENGTH } from "@checkfu/sdk/Limits"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import type { SessionEventRow } from "../Session/SessionStore.ts"

/** The most cases a suggestion offers. */
export const MAX_SUGGESTED_CASES = 10
/** How far back suggestions read the agent's runs. */
export const SUGGESTION_WINDOW_MS = 7 * 24 * 60 * 60 * 1000
/** The most failed and completed runs whose turns a suggestion reads, each. */
export const SUGGESTION_RUNS_READ = 20

/** The one grader every suggested set carries: it reads the input, the expected reply when there is one, and the reply. */
export const SUGGESTED_RUBRIC =
	"Does the reply answer the request correctly, giving the same answer as the expected reply when one is given?"

const TextBlocks = Schema.Struct({
	content: Schema.Array(
		Schema.Struct({ type: Schema.String, text: Schema.optionalKey(Schema.String) }),
	),
	imported: Schema.optionalKey(Schema.Boolean),
})
const decodeBlocks = Schema.decodeUnknownOption(Schema.fromJsonString(TextBlocks))

const textOf = (payloadJson: string): string | null => {
	const blocks = Option.getOrUndefined(decodeBlocks(payloadJson))
	if (blocks === undefined) {
		return null
	}
	const text = blocks.content
		.flatMap((block) => (block.text === undefined ? [] : [block.text]))
		.join("\n")
		.trim()
	return text === "" ? null : text
}

/** A turn's first message and its last reply, as text. */
export interface TurnExchange {
	readonly input: string | null
	readonly reply: string | null
}

/** Reads a turn's events into the message that opened it and the agent's last reply. */
export const turnExchange = (events: ReadonlyArray<SessionEventRow>): TurnExchange => {
	let input: string | null = null
	let reply: string | null = null
	for (const event of events) {
		if (event.type === "user.message" && input === null) {
			input = textOf(event.payloadJson)
		} else if (event.type === "agent.message") {
			reply = textOf(event.payloadJson) ?? reply
		}
	}
	return { input, reply }
}

/** Where a suggested case came from. */
export type SuggestionSource =
	| {
			readonly type: "failed"
			readonly error_type: string | null
			readonly session_id: string
			readonly turn: number
	  }
	| {
			readonly type: "common"
			readonly runs: number
			readonly session_id: string
			readonly turn: number
	  }

/** One read run of the agent: where it ran and what was said. */
export interface ReadRun {
	readonly session_id: string
	readonly turn: number
	readonly error_type: string | null
	readonly exchange: TurnExchange
}

/** A suggested case and the run it came from. */
export interface SuggestedCase {
	readonly id: string
	readonly input: string
	readonly expected: string | null
	readonly source: SuggestionSource
}

// Inputs of one shape start with the same words, with numbers and case set aside.
const shapeOf = (input: string): string =>
	input
		.toLowerCase()
		.replaceAll(/\d+/gu, "#")
		.split(/\s+/u)
		.filter((word) => word !== "")
		.slice(0, 4)
		.join(" ")

const fits = (text: string) => text.length <= MAX_MESSAGE_TEXT_LENGTH

/**
 * Picks up to ten cases with fixed rules and no model: one for each failed run whose message no other case has
 * (newest first), and one for each shape of completed runs' messages (the most common shapes first, each with that
 * run's reply as the expected one). Failures take at most half the cases while there are common shapes to fill
 * the rest.
 */
export const suggestEvalCases = (
	failed: ReadonlyArray<ReadRun>,
	completed: ReadonlyArray<ReadRun>,
): ReadonlyArray<SuggestedCase> => {
	const seen = new Set<string>()
	const failures: Array<Omit<SuggestedCase, "id">> = []
	for (const run of failed) {
		const input = run.exchange.input
		if (input === null || !fits(input) || seen.has(input)) {
			continue
		}
		seen.add(input)
		failures.push({
			input,
			expected: null,
			source: {
				type: "failed",
				error_type: run.error_type,
				session_id: run.session_id,
				turn: run.turn,
			},
		})
	}
	const shapes = new Map<
		string,
		Array<ReadRun & { readonly input: string; readonly reply: string }>
	>()
	for (const run of completed) {
		const { input, reply } = run.exchange
		if (input === null || reply === null || !fits(input) || !fits(reply) || seen.has(input)) {
			continue
		}
		const shape = shapeOf(input)
		shapes.set(shape, [...(shapes.get(shape) ?? []), { ...run, input, reply }])
	}
	const common: Array<Omit<SuggestedCase, "id">> = []
	for (const runs of [...shapes.values()].toSorted((a, b) => b.length - a.length)) {
		const [newest] = runs
		if (newest === undefined || seen.has(newest.input)) {
			continue
		}
		seen.add(newest.input)
		common.push({
			input: newest.input,
			expected: newest.reply,
			source: {
				type: "common",
				runs: runs.length,
				session_id: newest.session_id,
				turn: newest.turn,
			},
		})
	}
	const half = MAX_SUGGESTED_CASES / 2
	const failedTaken = Math.max(half, MAX_SUGGESTED_CASES - common.length)
	return [...failures.slice(0, failedTaken), ...common]
		.slice(0, MAX_SUGGESTED_CASES)
		.map((suggested, index) => ({
			id: `${suggested.source.type}-${index + 1}`,
			...suggested,
		}))
}
