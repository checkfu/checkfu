import { Callout } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { Component, Mount } from "effect/ui"
import type { Html } from "effect/ui/html"
import { Effect, Schema } from "effect"
import { ApiError, errorMessage } from "../api.ts"
import { automationPath } from "../automation-run-path.ts"
import { routeLink } from "./Collection.ts"

const FocusBlocker = Mount.make("FocusArchiveBlocker", {}, (link: HTMLAnchorElement) =>
	Effect.sync(() => {
		link.focus()
		return Component.noop
	}),
)

export const ArchiveFailure = Schema.Struct({
	message: Schema.String,
	automationId: Schema.NullOr(Schema.String),
})

export const archiveFailureOf = (error: unknown): typeof ArchiveFailure.Type => ({
	message: errorMessage(error),
	automationId: error instanceof ApiError ? (error.automationId ?? null) : null,
})

export const archiveFailureNotice = <M>(
	h: Html.H<M>,
	{ message, automationId }: typeof ArchiveFailure.Type,
	resource: "Agent" | "Environment" | "artifact" | "memory store",
	navigate: (href: string) => M,
) => {
	if (automationId === null) {
		return Callout(h, "error", [message])
	}
	const href = automationPath(automationId)
	return Callout(h, "error", [
		h.p.children(
			`An Automation still uses this ${resource}. Change or archive that Automation before trying again.`,
		),
		routeLink(h, href, navigate(href))
			.attrs(sx(ui.underlined))
			.onMount(FocusBlocker())
			.children("Open blocking Automation"),
	])
}
