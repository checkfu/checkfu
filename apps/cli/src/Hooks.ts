import { idempotencyHeaderError } from "@checkfu/sdk/IdempotencyKey"
import * as Effect from "effect/Effect"
import type * as Stdio from "effect/Stdio"
import type { CheckfuClient } from "./Client.ts"
import { usageError } from "./Errors.ts"
import type { CliFailure } from "./Errors.ts"
import { writeStderrLine } from "./TerminalOutput.ts"

export const validateIdempotencyKeyHeader = (value: string): Effect.Effect<string, CliFailure> => {
	const reason = idempotencyHeaderError(value)
	return reason === undefined ? Effect.succeed(value) : usageError(`--idempotency-key ${reason}.`)
}

export const ensureIdempotencyKeyHeader = (
	client: CheckfuClient,
	headers: Record<string, string>,
): Effect.Effect<
	Record<string, string> & { readonly "idempotency-key": string },
	CliFailure,
	Stdio.Stdio
> =>
	Effect.gen(function* () {
		const supplied = headers["idempotency-key"]
		if (supplied !== undefined) {
			return { ...headers, "idempotency-key": supplied }
		}
		const key = yield* client.generateIdempotencyKey
		yield* writeStderrLine(`Idempotency-Key: ${key}`)
		return { ...headers, "idempotency-key": key }
	})
