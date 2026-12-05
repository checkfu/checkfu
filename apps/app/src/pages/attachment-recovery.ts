import { Component } from "@effect/ui"
import { Schema } from "effect"

export const AttachmentRecovery = Schema.NullOr(
	Schema.Struct({
		key: Schema.String,
		phase: Schema.Literals(["sign-in", "dismissed", "ready"]),
	}),
)

export const finishAttachmentSignIn = (
	recovery: typeof AttachmentRecovery.Type,
	phase: "dismissed" | "ready",
) => (recovery?.phase === "sign-in" ? { ...recovery, phase } : recovery)

export const AttachmentSignIn = Component.lazy("AttachmentSignIn", () =>
	import("./AttachmentSignIn.ts").then(({ AttachmentSignIn }) => AttachmentSignIn),
)
