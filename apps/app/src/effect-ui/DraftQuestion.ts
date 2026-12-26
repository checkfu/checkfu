import { Command, Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Effect, Schema } from "effect"
import { draftDiscardDialog } from "./DraftDiscardDialog.ts"
import { goOn, held, holds, tell } from "./DraftGuard.ts"
import { DraftQuestion as Question } from "./Navigation.ts"

class Answer extends Command.Service<Answer>()("dashboard/AnswerDraftQuestion", {
	args: { leave: Schema.Boolean },
}) {
	static readonly layer = this.toLayer(({ leave }) =>
		Effect.suspend(() => {
			if (!leave) {
				held.current = null
				tell()
				return Effect.void
			}
			const released = [...holds]
			for (const [, hold] of released) {
				hold.release()
				hold.discard()
			}
			// Back and Forward are held only when they leave the page, and the browser moves later.
			if (held.current?.attempt._tag === "Go") {
				return goOn
			}
			// A form that is still there, as after a move within its page, holds again.
			return Effect.uninterruptible(
				Effect.andThen(
					goOn,
					Effect.sync(() =>
						queueMicrotask(() => {
							for (const [key, hold] of released) {
								if (holds.get(key) === hold) {
									hold.block()
								}
							}
						}),
					),
				),
			)
		}),
	)
}

const Message = UiSchema.TaggedEnum({ KeepEditing: {}, Discard: {} })

/** The question about the held navigation, drawn by the Dashboard. */
export const DraftQuestion = Html.component({
	name: "DraftQuestion",
	props: Question,
	model: Schema.Null,
	message: Message,
	restore: false,
})
	.make({
		init: () => null,
		update: {
			KeepEditing: ($) => $.run(Answer.make({ leave: false })),
			Discard: ($) => $.run(Answer.make({ leave: true })),
		},
		view: (h) =>
			draftDiscardDialog(h, {
				resource: h.props.resource,
				closing: false,
				pending: h.props.saving,
				keepEditing: Message.KeepEditing(),
				confirm: Message.Discard(),
			}),
	})
	.pipe(Component.provide(Answer.layer))

/** The same question for an edit that closes and stays on its page. */
export const CloseQuestion = Html.component({
	name: "CloseQuestion",
	props: Question,
	model: Schema.Null,
	message: Message,
	events: Message,
	restore: false,
}).make({
	init: () => null,
	update: ($, message) => $.emit(message),
	view: (h) =>
		draftDiscardDialog(h, {
			resource: h.props.resource,
			closing: true,
			pending: h.props.saving,
			keepEditing: Message.KeepEditing(),
			confirm: Message.Discard(),
		}),
})
