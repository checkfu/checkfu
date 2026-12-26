import { Command, Router, Subscription } from "effect/ui"
import { Context, Effect, Exit, Schema, Scope } from "effect"
import { draftGuard } from "./Navigation.ts"

export const DraftDiscard = Schema.NullOr(Schema.Union([Schema.Literal("close"), Router.Attempt]))

// Apply the blocker with the form update so a quick navigation sees the edit.
export const blockDraftNavigation = <Message>(
	key: string,
	toMessage: (attempt: Router.Attempt) => Message,
) =>
	Subscription.direct<typeof toMessage, Message, Router.Router>(
		"dashboard/BlockDraftNavigation",
		key,
		toMessage,
		(context, controls) => {
			const router = Context.get(context, Router.Router)
			const scope = Scope.makeUnsafe()
			Effect.runSync(
				Scope.provide(scope)(
					router.block(key, (attempt) =>
						controls.enter((latest) => controls.emit(latest(attempt))),
					),
				),
			)
			draftGuard.change(1)
			return () => {
				draftGuard.change(-1)
				Effect.runSync(Scope.close(scope, Exit.void))
			}
		},
	)

export class RetryDiscardedNavigation extends Command.Service<RetryDiscardedNavigation>()(
	"dashboard/RetryDiscardedNavigation",
	{ args: { attempt: Router.Attempt }, success: Router.Outcome },
) {
	static readonly layer = this.toLayer(
		Effect.map(
			Router.Router,
			(router) =>
				({ attempt }) =>
					Effect.flatMap(
						Effect.promise(() => import("./DraftDiscardDialog.ts")),
						({ retryNavigation }) => retryNavigation(router, attempt),
					),
		),
	)
}
