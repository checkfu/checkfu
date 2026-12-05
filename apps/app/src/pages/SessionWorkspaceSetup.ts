import { Button, Callout } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { Component, Mount, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Effect, Schema } from "effect"
import { CollectionError, routeLink } from "../effect-ui/Collection.ts"
import { hrefWith } from "../effect-ui/Navigation.ts"
import { signInSearch } from "../return-to.ts"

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

const Open = { href: Schema.String }
const LinkMessage = UiSchema.TaggedEnum({ Open })
const NoticeMessage = UiSchema.TaggedEnum({
	Open,
	RetrySource: { id: Schema.String },
})

const linkErrors = {
	agent: ["This link does not specify a valid Agent version.", "Open session setup"],
	accounts: ["This link contains invalid test accounts.", "Continue without linked accounts"],
	"account-pin": [
		"Linked test accounts require a saved Agent version.",
		"Continue without linked accounts",
	],
	artifact: ["Choose an Artifact and a positive version number.", "Open session setup"],
} as const

export const SessionSetupLinkError = Html.component({
	name: "SessionSetupLinkError",
	props: Schema.Struct({
		issue: Schema.Literals(["agent", "accounts", "account-pin", "artifact"]),
		href: Schema.String,
	}),
	model: Schema.Null,
	message: LinkMessage,
	events: LinkMessage,
	restore: false,
}).make({
	init: () => null,
	update: ($, message) => $.emit(message),
	view: (h) => {
		const { issue, href } = h.props
		const [message, label] = linkErrors[issue]
		return Callout(h, "error", [
			message,
			" ",
			routeLink(h, href, LinkMessage.Open({ href })).attrs(sx(ui.underlined)).children(label),
		])
	},
})

export const SessionWorkspaceNotice = Html.component({
	name: "SessionWorkspaceNotice",
	props: Schema.Struct({
		source: Schema.String,
		draftHref: Schema.String,
		error: Schema.NullOr(CollectionError),
		workspace: Schema.NullOr(
			Schema.Struct({
				sessionId: Schema.String,
				title: Schema.String,
				repositoryAccess: Schema.Boolean,
				credentialReview: Schema.Boolean,
				switchedRuntime: Schema.Boolean,
				customizedAgent: Schema.Boolean,
			}),
		),
	}),
	model: Schema.Null,
	message: NoticeMessage,
	events: NoticeMessage,
	restore: false,
}).make({
	init: () => null,
	update: ($, message) => $.emit(message),
	view: (h) => {
		const { source, draftHref, error, workspace } = h.props
		const link = (href: string, text: string) =>
			routeLink(h, href, NoticeMessage.Open({ href })).attrs(sx(ui.underlined)).children(text)
		if (workspace !== null) {
			return Callout(h, "info", [
				h.p.children(
					"Workspace from ",
					link(`/sessions/${encodeURIComponent(workspace.sessionId)}`, workspace.title),
					". Add a task for the new session.",
				),
				workspace.repositoryAccess
					? h.p.children("Enter a fresh token for each private repository.")
					: null,
				workspace.credentialReview
					? h.p.children("Review connections and choose Vaults for machine access.")
					: null,
				workspace.switchedRuntime
					? h.p.children(
							"This draft uses the saved Agent runtime. The source session switched runtimes.",
						)
					: null,
				workspace.customizedAgent
					? h.p.children(
							"This draft uses the saved Agent settings. To customize the new session, open Session options.",
						)
					: null,
			])
		}
		return error === null
			? h.p.attr("role", "status").children("Loading the source workspace…")
			: Callout(h, "error", [
					error.message,
					" ",
					error.signedOut
						? link(hrefWith("/sign-in", signInSearch(draftHref)), "Sign in")
						: error.unavailable
							? link("/sessions/new", "Open a blank draft")
							: Button(h, { variant: "outline", size: "sm" })
									.on("click", NoticeMessage.RetrySource({ id: source }))
									.children("Retry"),
				])
	},
})
