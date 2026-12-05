import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { Component, Mount } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Effect, Schema } from "effect"

export const FocusSetupHeading = Mount.make(
	"dashboard/FocusSetupHeading",
	{ args: { enabled: Schema.Boolean } },
	(heading: HTMLHeadingElement, { enabled }) =>
		Effect.sync(() => {
			if (enabled) {
				const document = heading.ownerDocument
				document.defaultView?.requestAnimationFrame(() => {
					if (heading.isConnected && document.activeElement === document.body) {
						heading.focus()
					}
				})
			}
			return Component.noop
		}),
)

export const SessionSetupHeading = Html.component({
	name: "SessionSetupHeading",
	model: Schema.Null,
	message: Schema.Never,
	restore: false,
}).make({
	init: () => null,
	update: ($) => $.model,
	view: (h) =>
		h.h2
			.attrs({ tabindex: "-1", ...sx(ui.medium) })
			.onMount(FocusSetupHeading({ enabled: true }))
			.children("Workspace"),
})
