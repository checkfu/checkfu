import { Command, Component, Subscription, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Effect, Schema, Stream } from "effect"
import { preloadAllScreens, preloadScreens } from "./ScreenPreload.ts"

const PreloaderMessage = UiSchema.TaggedEnum({ Approached: { href: Schema.String } })

// Once the shell is drawn, the chunks of the screens the sidebar opens are asked for while the browser
// is idle.
class Start extends Command.Service<Start>()("dashboard/ScreenPreloaderStart", {}) {
	static readonly layer = this.toLayer(() => Effect.promise(() => preloadAllScreens()))
}

class Preload extends Command.Service<Preload>()("dashboard/ScreenPreloaderPreload", {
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
 * Draws nothing. It asks for a screen's chunks when the pointer comes to its sidebar link, so a visit
 * does not wait for them behind the page's fallback.
 */
export const ScreenPreloader = Html.component({
	name: "ScreenPreloader",
	props: Schema.Struct({}),
	model: Schema.Null,
	message: PreloaderMessage,
	restore: false,
})
	.make({
		init: ($) => $.set(null).run(Start.make()),
		update: { Approached: ($, { href }) => $.run(Preload.make({ href })) },
		subscriptions: () => [
			Subscription.make(
				"approached",
				Stream.fromEventListener<PointerEvent>(document, "pointerover").pipe(
					Stream.map((event) => sidebarLink(event.target)),
					Stream.filter((href) => href !== undefined),
					Stream.map((href) => PreloaderMessage.Approached({ href })),
				),
			),
		],
		view: (h) => h.span.attrs({ hidden: "" }),
	})
	.pipe(Component.provide([Start.layer, Preload.layer]))
