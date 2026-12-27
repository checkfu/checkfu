import { ERROR_CODES } from "@checkfu/sdk/ErrorCodes"
import { SessionId } from "@checkfu/sdk/Schemas"
import type { SessionSnapshot } from "@checkfu/sdk/Schemas"
import * as DateTime from "effect/DateTime"
import * as Ref from "effect/Ref"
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

type Seen = Pick<SessionSnapshot, "status" | "turn" | "machine" | "settled"> | null

/** What the session was last seen doing; null when the deployment did not answer. */
const whatHolds = (seen: Seen): string => {
	if (seen === null) {
		return "The deployment did not answer when it was last asked."
	}
	if (seen.status === "running") {
		return `Turn ${seen.turn} still runs.`
	}
	if (seen.machine?.state === "awake" && seen.machine.reason === "command") {
		return "Its machine is starting or runs a command."
	}
	if (seen.machine?.state === "awake" && seen.machine.reason === "background_process") {
		const until = seen.machine.sleeps_at
		return `A background process holds its machine${until === null ? "" : `, until ${DateTime.formatIso(until)} at the latest`}.`
	}
	return "A message waits for its turn, a subagent session still runs, or its machine does not answer."
}

const waitUntilSettled = (client: CheckfuClient, sessionId: SessionId, seen: Ref.Ref<Seen>) =>
	client.api.sessions.get({ params: { session_id: sessionId } }).pipe(
		Effect.catchIf(isGatewayError, () => Effect.succeed(null)),
		Effect.mapError(formatClientError),
		Effect.filterOrFail(
			(session) => session?.settled !== undefined || session === null,
			() => failure("This deployment does not say when a session is finished. Update it first."),
		),
		Effect.tap((session) => Ref.set(seen, session)),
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
			const seen = yield* Ref.make<Seen>(null)
			const readResult = Effect.gen(function* () {
				yield* waitUntilSettled(client, sessionId, seen)
				// A message that was dropped or taken back has no run, so the last run is not the one waited for unless a
				// turn started, or ended, since.
				const [latest] = (yield* client.api.sessions
					.listEvents({
						params: { session_id: sessionId },
						query: {
							types: [
								"session.status_running",
								"session.status_idle",
								"session.error",
								"user.message_cancelled",
							],
							order: "desc",
							limit: 1,
						},
					})
					.pipe(Effect.mapError(formatClientError))).data
				if (
					latest?.type === "session.error" &&
					latest.error.type === ERROR_CODES.admissionTimeout
				) {
					return yield* failure(latest.error.message)
				}
				if (latest?.type === "user.message_cancelled") {
					return yield* failure(
						`The last message of session ${sessionId} was taken back before its run started, so there is no run.`,
					)
				}
				const runs = yield* client.api.sessions
					.listRuns({ params: { session_id: sessionId }, query: { limit: 1, order: "desc" } })
					.pipe(Effect.mapError(formatClientError))
				return runs.data[0]
			})
			const last = yield* Option.match(timeout, {
				onNone: () => readResult,
				onSome: (seconds) =>
					readResult.pipe(
						Effect.timeoutOrElse({
							duration: Duration.seconds(seconds),
							orElse: () =>
								Effect.flatMap(Ref.get(seen), (session) =>
									networkFailure(
										session?.settled === true
											? `Session ${sessionId} settled, but its final result was unavailable within ${seconds} ${seconds === 1 ? "second" : "seconds"}.`
											: `Session ${sessionId} is not finished after ${seconds} seconds. ${whatHolds(session)}`,
									),
								),
						}),
					),
			})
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
				"Exit 0 when the last run completed, 3 when it waits for an answer, 7 at the timeout, 1 when its last message was taken back or dropped from the queue, and otherwise as a failed run does",
		},
	]),
)
