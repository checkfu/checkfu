import { Query } from "@effect/ui"
import { Schema } from "effect"

export const SessionsChanged = Query.Tag("dashboard/SessionsChanged")

export const SessionKey = { sessionId: Schema.String }
