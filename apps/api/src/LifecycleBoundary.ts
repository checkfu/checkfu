import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import { loopbackTestUrl } from "./Sqlite/TurnTelemetry.ts"

/** Loopback URL a lifecycle crash test listens on; unset everywhere else. */
export const LIFECYCLE_KILL_URL_ENV = "CHECKFU_LIFECYCLE_KILL_URL"

const readKillUrl = loopbackTestUrl(Config.option(Config.String(LIFECYCLE_KILL_URL_ENV)))

const askKillSwitch = async (url: string, boundary: string, sessionId: string): Promise<string> => {
	const response = await fetch(url, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ boundary, session_id: sessionId }),
	})
	return response.text()
}

/**
 * Marks a cross-object boundary of a session lifecycle operation: every write before it has
 * committed, and the step named by `boundary` has not started. A no-op unless a crash test sets
 * `CHECKFU_LIFECYCLE_KILL_URL`. Then the test hears of the boundary and may answer `hold`, which
 * parks the operation here until the test kills the process.
 */
export const lifecycleBoundary = (boundary: string, sessionId: string): Effect.Effect<void> =>
	Effect.flatMap(readKillUrl, (url) =>
		url === undefined
			? Effect.void
			: Effect.flatMap(
					Effect.promise(() => askKillSwitch(url, boundary, sessionId)),
					(answer) =>
						answer === "hold" ? Effect.promise(() => new Promise<never>(() => {})) : Effect.void,
				),
	)

/** Worker `env` snippet forwarding `CHECKFU_LIFECYCLE_KILL_URL` only when a crash test sets it. */
export const lifecycleKillWorkerEnv: Effect.Effect<Readonly<Record<string, string>>> = Effect.map(
	readKillUrl,
	(url): Readonly<Record<string, string>> =>
		url === undefined ? {} : { [LIFECYCLE_KILL_URL_ENV]: url },
)
