import { Query } from "effect/ui"
import { Schema } from "effect"

export const SessionsChanged = Query.Tag("dashboard/SessionsChanged")

/** Asked again whenever a message starts to wait, is taken back, or joins a turn. */
export const SessionQueueChanged = Query.Tag("dashboard/SessionQueueChanged")

export const SessionKey = { sessionId: Schema.String }
