import { Command, Component, Router, Subscription, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Context, Effect, Exit, Schema, Scope } from "effect"
import { draftGuard, DraftQuestion } from "./Navigation.ts"

/** What the question calls the draft. */
type DraftResource =
	| "agent"
	| "automation"
	| "environment"
	| "memory"
	| "model"
	| "session"
	| "skill"
	| "workflow"

interface Hold {
	readonly resource: DraftResource
	readonly saving: boolean
	readonly block: () => void
	readonly release: () => void
	/** Tells the form that the person discarded its draft. */
	readonly discard: () => void
}
interface HeldNavigation {
	current: {
		readonly attempt: Router.Attempt
		readonly router: Context.Service.Shape<typeof Router.Router>
		readonly dropped: boolean
	} | null
}
export const holds = new Map<string, Hold>()

/** The navigation held back. It is dropped with the last hold unless a save or a discard sent it on. */
export const held: HeldNavigation = { current: null }

export const tell = (count: -1 | 0 | 1 = 0) => {
	const [hold] = holds.values()
	draftGuard.change(
		count,
		held.current === null || hold === undefined
			? null
			: {
					resource: hold.resource,
					saving: [...holds.values()].some(({ saving }) => saving),
				},
	)
}

const forget = (key: string, hold: Hold) => {
	hold.release()
	if (holds.get(key) === hold) {
		holds.delete(key)
		tell(-1)
	}
}

/** Runs the navigation that was held back, also once it has closed what asked for it. */
export const goOn = Effect.uninterruptible(
	Effect.gen(function* () {
		if (held.current === null) {
			return
		}
		const { attempt, router } = held.current
		held.current = null
		tell()
		// The question has loaded this already, unless it failed to.
		const retry = yield* Effect.promise(() =>
			import("./DraftDiscardDialog.ts").then(
				(module) => module.retryNavigation(router, attempt),
				() => router.retry(attempt),
			),
		)
		yield* retry
	}),
)

/**
 * Holds every navigation while a form has unsaved work or saves it, and has the Dashboard ask about it.
 * Only `AfterSave` or the person's own discard sends a held navigation on: a form that stops holding
 * for another reason, such as a failed save with nothing unsaved, drops it.
 */
export const holdDraft = <Message = never>(
	key: string,
	draft: Pick<Hold, "resource" | "saving">,
	onDiscard?: () => Message,
) =>
	Subscription.direct<typeof onDiscard, Message, Router.Router>(
		"dashboard/HoldDraft",
		[key, draft.saving],
		onDiscard,
		(context, controls) => {
			const router = Context.get(context, Router.Router)
			let scope = Scope.makeUnsafe()
			const hold: Hold = {
				...draft,
				block: () => {
					scope = Scope.makeUnsafe()
					Effect.runSync(
						Scope.provide(scope)(
							router.block(key, (attempt) =>
								controls.enter(() => {
									held.current = { attempt, router, dropped: false }
									tell()
								}),
							),
						),
					)
				},
				release: () => Effect.runSync(Scope.close(scope, Exit.void)),
				discard: () =>
					controls.enter((latest) => {
						if (latest !== undefined) {
							controls.emit(latest())
						}
					}),
			}
			if (held.current?.dropped === true) {
				held.current = null
			}
			hold.block()
			const known = holds.has(key)
			holds.set(key, hold)
			tell(known ? 0 : 1)
			return () => {
				hold.release()
				// A form that starts or stops saving holds again at once: its draft was there all along.
				queueMicrotask(() => {
					forget(key, hold)
					if (holds.size === 0 && held.current !== null) {
						held.current = { ...held.current, dropped: true }
					}
				})
			}
		},
	)

/**
 * Follows a successful save: the person goes where they wanted to go meanwhile, or else to `href`.
 * Another form's unsaved draft on the same page still asks first.
 * A form that closes with its save closes after this: a closed form runs no commands.
 */
export class AfterSave extends Command.Service<AfterSave>()("dashboard/AfterSave", {
	args: { key: Schema.String, href: Schema.optionalKey(Schema.String) },
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Router.Router,
			(router) =>
				({ key, href }) =>
					Effect.suspend(() => {
						const hold = holds.get(key)
						if (hold !== undefined) {
							forget(key, hold)
						}
						if (held.current === null) {
							return href === undefined ? Effect.void : router.navigate(href)
						}
						return holds.size === 0 ? goOn : Effect.void
					}),
		),
	)
}

const QuestionUnavailable = Html.component({
	name: "DraftQuestionUnavailable",
	props: DraftQuestion,
	model: Schema.Null,
	message: UiSchema.TaggedEnum({}),
	restore: false,
}).make({
	init: () => null,
	update: ($) => $.model,
	view: (h) =>
		h.p
			.attr("role", "alert")
			.children(`Save your ${h.props.resource} changes before you leave, or reload to drop them.`),
})

draftGuard.part = Component.lazy("DraftQuestion", () =>
	import("./DraftQuestion.ts").then(
		(module) => module.DraftQuestion,
		() => QuestionUnavailable,
	),
)
