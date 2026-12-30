import { Callout } from "@checkfu/ui/controls"
import { Schema } from "effect"
import { Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { newIdempotencyKey } from "../api.ts"
import { mayWrite, ReadRole, RetryRole, accessFailure } from "../effect-ui/WorkspaceRole.ts"
import { loadingPart } from "../effect-ui/loadingPart.ts"
import {
	afterRunFailure,
	rerunButton,
	RunAttempt,
	runAttemptMessages,
	RunAutomation,
	RunRecoveryState,
} from "./AutomationRunAttempt.ts"

const RunRecovery = Component.lazy("AutomationRerunRecovery", () =>
	import("./AutomationRunFeedback.ts").then(({ AutomationRunRecovery }) => AutomationRunRecovery),
)
const Message = UiSchema.TaggedEnum({
	RetryAccess: {},
	Rerun: {},
	...runAttemptMessages,
	Authenticated: {},
	Discard: {},
})
const Events = UiSchema.TaggedEnum({ Queued: { run: Schema.Finite }, SignIn: {} })

export const AutomationRerun = Html.component({
	name: "AutomationRerun",
	props: Schema.Struct({
		automation: Schema.String,
		runId: Schema.String,
		run: Schema.Finite,
		start: Schema.String,
	}),
	model: Schema.Struct({
		pending: Schema.Boolean,
		runAttempt: Schema.NullOr(RunAttempt),
		runRecovery: RunRecoveryState,
		error: Schema.NullOr(Schema.String),
	}),
	message: Message,
	events: Events,
	restore: false,
	queries: { role: { query: ReadRole, args: () => ({ visit: 0 }), restore: false } },
})
	.make({
		init: () => ({ pending: false, runAttempt: null, runRecovery: null, error: null }),
		update: {
			RetryAccess: ($) => $.run(RetryRole.make({ visit: 0 })),
			Rerun: ($) => {
				const { pending, runAttempt, runRecovery } = $.model
				if (pending || runRecovery !== null) {
					return $.model
				}
				const attempt = runAttempt ?? {
					id: $.props.automation,
					key: newIdempotencyKey(),
					scope: null,
					replay: { runId: $.props.runId, start: $.props.start },
				}
				return $.evolve({ pending: true, error: null, runAttempt: attempt }).run(
					RunAutomation.make(attempt),
				)
			},
			RunQueued: ($, { receipt }) =>
				$.evolve({ pending: false, runAttempt: null }).emit(Events.Queued({ run: receipt.run })),
			RunFailed: ($, failure) => {
				const next = $.evolve({ pending: false, ...afterRunFailure($.model.runAttempt, failure) })
				return failure.signedOut && failure.scope === null ? next.emit(Events.SignIn()) : next
			},
			Authenticated: ($) => $.evolve({ runRecovery: null }),
			Discard: ($) =>
				$.model.pending ? $.model : $.evolve({ runAttempt: null, runRecovery: null, error: null }),
		},
		view: (h, { pending, runAttempt, runRecovery, error }) => {
			if (!mayWrite(h.queries.role)) {
				return h.div.children(accessFailure(h, h.queries.role, Message.RetryAccess()))
			}
			const kept = typeof runAttempt?.scope === "string"
			return h.div.children(
				rerunButton(h, {
					run: h.props.run,
					label: pending
						? kept
							? "Retrying run…"
							: "Starting run…"
						: kept
							? "Retry run"
							: "Rerun",
					disabled: pending || runRecovery !== null,
					send: Message.Rerun(),
				}),
				error === null ? null : Callout(h, "error", [error]),
				runRecovery === null && !kept
					? null
					: RunRecovery(h, {
							props: { recovery: runRecovery, canDiscard: kept, busy: pending },
							onEmit: {
								Authenticated: () => Message.Authenticated(),
								Discard: () => Message.Discard(),
							},
							fallback: (result) => loadingPart(h, result, "run recovery"),
						}),
			)
		},
	})
	.pipe(Component.provide([RunAutomation.layer, ReadRole.layer, RetryRole.layer]))
