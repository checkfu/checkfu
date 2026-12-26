import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import { resumeCall } from "./SseReconnect.ts"

/** What the program that follows a session's events shows while it reconnects and once it gives up. */
export const SseFollow = Context.Reference<{
	/** Runs once when a connection is lost, before the first wait. */
	readonly onLost: Effect.Effect<void>
	readonly resumeAdvice: (sessionId: string, seq: string) => string
}>("@checkfu/sdk/SseFollow", {
	defaultValue: () => ({
		onLost: Effect.void,
		resumeAdvice: resumeCall,
	}),
})
