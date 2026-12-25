import { ERROR_CODES } from "@checkfu/sdk/ErrorCodes"
import { SessionId } from "@checkfu/sdk/Schemas"
import * as Command from "effect/cli/Command"
import * as Flag from "effect/cli/Flag"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schedule from "effect/Schedule"
import type { CheckfuClient } from "../Client.ts"
import { failure, formatClientError, isGatewayError, networkFailure } from "../Errors.ts"
import { COMMAND } from "../Invocation.ts"
import { getClient, renderOutput } from "../RootCommand.ts"
import { endWithRun } from "./Run.ts"

const POLLS = Schedule.min([Schedule.exponential("250 millis", 1.5), Schedule.spaced("5 seconds")])

const waitUntilSettled = (client: CheckfuClient, sessionId: SessionId) =>
	client.api.sessions.get({ params: { session_id: sessionId } }).pipe(
		Effect.catchIf(isGatewayError, () => Effect.succeed(null)),
		Effect.mapError(formatClientError),
		Effect.filterOrFail(
			(session) => session?.settled !== undefined || session === null,
			() => failure("This deployment does not say when a session is finished. Update it first."),
		),
		Effect.repeat({ schedule: POLLS, until: (session) => session?.settled === true }),
	)

export const sessionsWaitCommand = Command.make(
	"wait",
	{
		sessionId: Flag.String("session-id").pipe(
			Flag.withSchema(SessionId),
			Flag.withMetavar("ID"),
			Flag.withDescription("The session to wait for"),
		),
		timeout: Flag.Int("timeout").pipe(
			Flag.withMetavar("SECONDS"),
			Flag.withDescription("Maximum time in seconds to wait (default: no limit)"),
			Flag.filter(
				(seconds) => seconds > 0,
				() => "--timeout must be a positive number of seconds.",
			),
			Flag.optional,
		),
	},
	({ sessionId, timeout }) =>
		Effect.gen(function* () {
			const client = yield* getClient
			const settled = waitUntilSettled(client, sessionId)
			yield* Option.match(timeout, {
				onNone: () => settled,
				onSome: (seconds) =>
					settled.pipe(
						Effect.timeoutOrElse({
							duration: Duration.seconds(seconds),
							orElse: () =>
								networkFailure(`Session ${sessionId} is not finished after ${seconds} seconds.`),
						}),
					),
			})
			// A dropped message has no run, so the last run is not the one waited for unless a turn started since.
			const [latest] = (yield* client.api.sessions
				.listEvents({
					params: { session_id: sessionId },
					query: { types: ["session.status_running", "session.error"], order: "desc", limit: 1 },
				})
				.pipe(Effect.mapError(formatClientError))).data
			if (latest?.type === "session.error" && latest.error.type === ERROR_CODES.admissionTimeout) {
				return yield* failure(latest.error.message)
			}
			const runs = yield* client.api.sessions
				.listRuns({ params: { session_id: sessionId }, query: { limit: 1, order: "desc" } })
				.pipe(Effect.mapError(formatClientError))
			const last = runs.data[0]
			yield* renderOutput(last ?? null)
			if (last !== undefined) {
				yield* endWithRun(last)
			}
		}),
).pipe(
	Command.withDescription(
		"Wait until a session, its subagents and its background processes are finished, and print its last run",
	),
	Command.withExamples([
		{
			command: `${COMMAND} sessions wait --session-id sess_123 --timeout 1800`,
			description:
				"Exit 0 when the last run completed, 3 when it waits for an answer, 7 at the timeout, 1 when its last message was dropped from the queue, and otherwise as a failed run does",
		},
	]),
)
