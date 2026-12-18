import { Command, Component, Subscription, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Effect, Schema, Stream } from "effect"
import { SIGNED_OUT_EVENT } from "../signed-out-event.ts"
import { watchSignedOut } from "../signed-out.ts"
import { preloadAllScreens, preloadScreens } from "./ScreenPreload.ts"

const ShellMessage = UiSchema.TaggedEnum({ Refused: {}, Approached: { href: Schema.String } })
const ShellEvents = UiSchema.TaggedEnum({ Refused: {} })

// Once the shell is drawn: the dashboard's own requests are watched for a refusal, and the chunks of
// the screens the sidebar opens are asked for while the browser is idle.
class Start extends Command.Service<Start>()("dashboard/ShellWatchStart", {}) {
	static readonly layer = this.toLayer(() =>
		Effect.promise(async () => {
			watchSignedOut()
			await preloadAllScreens()
		}),
	)
}

class Preload extends Command.Service<Preload>()("dashboard/ShellWatchPreload", {
	args: { href: Schema.String },
}) {
	static readonly layer = this.toLayer(({ href }) => Effect.promise(() => preloadScreens(href)))
}

const isElement = (target: EventTarget | null): target is Element =>
	target !== null && "closest" in target

const sidebarLink = (target: EventTarget | null): string | undefined =>
	isElement(target)
		? (target.closest("#dashboard-navigation a")?.getAttribute("href") ?? undefined)
		: undefined

/**
 * Draws nothing. It tells the dashboard when a page's own request is refused as not signed in (see
 * `signed-out.ts`), and asks for a screen's chunks when the pointer comes to its sidebar link, so a
 * visit does not wait for them behind the page's fallback.
 */
export const ShellWatch = Html.component({
	name: "ShellWatch",
	props: Schema.Struct({}),
	model: Schema.Null,
	message: ShellMessage,
	events: ShellEvents,
	restore: false,
})
	.make({
		init: ($) => $.set(null).run(Start.make()),
		update: {
			Refused: ($) => $.emit(ShellEvents.Refused()),
			Approached: ($, { href }) => $.run(Preload.make({ href })),
		},
		subscriptions: () => [
			Subscription.make(
				"refused",
				Stream.fromEventListener(document, SIGNED_OUT_EVENT).pipe(
					Stream.map(() => ShellMessage.Refused()),
				),
			),
			Subscription.make(
				"approached",
				Stream.fromEventListener<PointerEvent>(document, "pointerover").pipe(
					Stream.map((event) => sidebarLink(event.target)),
					Stream.filter((href) => href !== undefined),
					Stream.map((href) => ShellMessage.Approached({ href })),
				),
			),
		],
		view: (h) => h.span.attrs({ hidden: "" }),
	})
	.pipe(Component.provide([Start.layer, Preload.layer]))
