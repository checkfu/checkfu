import * as Effect from "effect/Effect"
import type { PlatformError } from "effect/PlatformError"
import * as Predicate from "effect/Predicate"
import * as Stdio from "effect/Stdio"
import * as Stream from "effect/Stream"
import { failure } from "./Errors.ts"
import type { CliFailure } from "./Errors.ts"

const UNSAFE_FOR_HUMANS = /(?![\t\n])[\p{Cc}\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/gu
const UNSAFE_IN_JSON = /[\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g

const unicodeEscape = (character: string): string =>
	`\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`

const hexEscape = (character: string): string => {
	const code = character.charCodeAt(0)
	return code <= 0xff ? `\\x${code.toString(16).padStart(2, "0")}` : unicodeEscape(character)
}

export const hasUnsafeTerminalCodePoint = (value: string): boolean =>
	value.search(UNSAFE_FOR_HUMANS) !== -1

export const escapeQuotedTerminalCodePoints = (value: string): string =>
	value.replaceAll(UNSAFE_FOR_HUMANS, unicodeEscape)

export const escapeTerminalControlCharacters = (value: string): string =>
	value.replaceAll("\r\n", "\n").replaceAll(UNSAFE_FOR_HUMANS, hexEscape)

export const stringifyTerminalSafeJson = (value: unknown, space?: number): string =>
	(JSON.stringify(value, null, space) ?? "null").replaceAll(UNSAFE_IN_JSON, unicodeEscape)

const unwritten = ({ message, cause }: PlatformError): CliFailure =>
	failure(
		`Could not write the output: ${Predicate.isError(cause) ? cause.message : message}. What the command changed on the server stays changed.`,
	)

const write = (
	to: "stdout" | "stderr",
	text: string,
): Effect.Effect<void, CliFailure, Stdio.Stdio> =>
	Effect.gen(function* () {
		const stdio = yield* Stdio.Stdio
		yield* Stream.make(text).pipe(
			Stream.run(stdio[to]({ endOnDone: false })),
			Effect.mapError(unwritten),
		)
	})

export const writeStdoutLine = (line: string): Effect.Effect<void, CliFailure, Stdio.Stdio> =>
	write("stdout", `${line}\n`)

export const writeStderrLine = (line: string): Effect.Effect<void, CliFailure, Stdio.Stdio> =>
	write("stderr", `${escapeTerminalControlCharacters(line)}\n`)
