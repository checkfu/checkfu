import { NO_BROWSER_LIVE_VIEW } from "@checkfu/pi/session-protocol"
import type { SessionBrowserLiveView } from "@checkfu/pi/session-protocol"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"

/** Mints live view links for the browser of one session conversation. A failed call fails with an `Error`. */
export const SessionBrowserSource = Context.Reference<
	(conversation: string) => Effect.Effect<SessionBrowserLiveView, Error>
>("@checkfu/api/SessionBrowserSource", {
	defaultValue: () => () => Effect.succeed(NO_BROWSER_LIVE_VIEW),
})
