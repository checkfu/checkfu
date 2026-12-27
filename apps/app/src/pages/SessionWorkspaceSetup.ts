import { Button, Callout, Field, Select } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import * as stylex from "@stylexjs/stylex"
import { Component, Mount, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Effect, Schema, Stream } from "effect"
import { focusIsFree } from "../effect-ui/FocusOnMount.ts"
import { automationRunOrigin } from "../automation-run-origin.ts"
import { CollectionError, routeLink } from "../effect-ui/Collection.ts"
import { hrefWith } from "../effect-ui/Navigation.ts"
import { Workspace } from "../effect-ui/WorkspaceData.ts"
import { signInSearch } from "../return-to.ts"
import { SessionStartIssue } from "./session-setup-choice.ts"

const hintStyles = stylex.create({
	action: {
		maxWidth: "100%",
		height: "auto",
		paddingInline: 0,
		whiteSpace: "normal",
		textAlign: "start",
		textDecorationLine: "underline",
	},
})
const startHints: Record<SessionStartIssue, string> = {
	agent: "Choose an Agent",
	environment: "Choose an environment",
	task: "Review the task",
	options: "Review Session options",
	attachment: "Review attachment",
	resources: "Review attached resources",
	credentials: "Review credentials",
	checking: "Checking Session setup…",
}
const startTargets = {
	agent: "#workspace-agent",
	environment: "#workspace-environment",
	task: "#session-task",
	options: "#session-options-trigger",
	attachment: "#session-attachment",
	resources: "#session-resources",
	credentials: "#session-credentials",
}

const ReviewStartIssue = Mount.make(
	"SessionStartHint.Review",
	{ args: { target: Schema.String }, beforeCommit: true },
	(button: HTMLButtonElement, { target }) =>
		Stream.fromEventListener(button, "click").pipe(
			Stream.runForEach(() =>
				Effect.sync(() => {
					const field = button.closest("[data-session-draft]")?.querySelector<HTMLElement>(target)
					const disclosure = field?.closest("details")
					if (disclosure !== null && disclosure !== undefined) {
						disclosure.open = true
					}
					field?.focus()
				}),
			),
			Effect.as(Component.noop),
		),
)

export const SessionStartHint = Html.component({
	name: "SessionStartHint",
	props: Schema.Struct({ issue: SessionStartIssue, selected: Schema.Boolean }),
	model: Schema.Null,
	message: Schema.Never,
	restore: false,
}).make({
	init: () => null,
	update: ($) => $.model,
	view: (h) => {
		const { issue, selected } = h.props
		if (issue === "checking") {
			return h.span.children(startHints.checking)
		}
		const text =
			selected && issue === "agent"
				? "Review the Agent"
				: selected && issue === "environment"
					? "Review the environment"
					: startHints[issue]
		return Button(h, { size: "sm", variant: "ghost", style: hintStyles.action })
			.onMount(ReviewStartIssue({ target: startTargets[issue] }))
			.children(text)
	},
})

export const FocusSetupHeading = Mount.make(
	"dashboard/FocusSetupHeading",
	{ args: { enabled: Schema.Boolean } },
	(heading: HTMLHeadingElement, { enabled }) =>
		Effect.sync(() => {
			if (enabled) {
				const document = heading.ownerDocument
				document.defaultView?.requestAnimationFrame(() => {
					if (heading.isConnected && focusIsFree(document)) {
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

export const SessionPinnedAgent = Html.component({
	name: "SessionPinnedAgent",
	props: Schema.Struct({ id: Schema.String, version: Schema.Int, label: Schema.String }),
	model: Schema.Null,
	message: Schema.Never,
	restore: false,
}).make({
	init: () => null,
	update: ($) => $.model,
	view: (h) => {
		const { id, version, label } = h.props
		return h.p.attrs(sx(ui.hint)).children(
			"Using ",
			h.a
				.attrs({
					href: hrefWith(`/agents/${encodeURIComponent(id)}`, { version }),
					target: "_blank",
					rel: "noopener noreferrer",
					"aria-label": `${label} (opens in a new tab)`,
					...sx(ui.underlined),
				})
				.children(label),
		)
	},
})

export const SessionSourceMessageIssue = Html.component({
	name: "SessionSourceMessageIssue",
	props: Schema.Struct({ issue: Schema.Literals(["empty", "failed", "images"]) }),
	model: Schema.Null,
	message: Schema.Never,
	restore: false,
}).make({
	init: () => null,
	update: ($) => $.model,
	view: (h) =>
		h.span
			.attrs({ role: "status", ...sx(ui.hint) })
			.children(
				h.props.issue === "images"
					? "Images were left out. Describe them in the task or attach them in the new session."
					: h.props.issue === "empty"
						? "The source Session has no saved user message."
						: "Could not load the first message. Try again.",
			),
})

const RevisionEvent = UiSchema.TaggedEnum({ ChangedRevision: { version: Schema.Int } })
export const SessionRevisionPicker = Html.component({
	name: "SessionRevisionPicker",
	props: Schema.Struct({
		original: Schema.Int,
		selected: Schema.Int,
		latest: Schema.NullOr(Schema.Int),
		disabled: Schema.Boolean,
	}),
	model: Schema.Null,
	message: RevisionEvent,
	events: RevisionEvent,
	restore: false,
}).make({
	init: () => null,
	update: ($, message) => $.emit(message),
	view: (h) => {
		const { original, selected, latest, disabled } = h.props
		const revisions = [
			...new Set(latest === null ? [original, selected] : [original, selected, latest]),
		]
		return Field(
			h,
			{
				id: "session-agent-revision",
				label: "Agent revision",
				description: "Changing revisions keeps the mounts and clears the selected connections.",
			},
			(attrs) => [
				Select(h)
					.attrs(attrs)
					.disabled(disabled)
					.value(String(selected))
					.on("change", ({ value }) => RevisionEvent.ChangedRevision({ version: Number(value) }))
					.children(
						revisions.map((version) =>
							h.option
								.attr("value", String(version))
								.children(
									`v${version}`,
									version === original ? " (source)" : version === latest ? " (latest)" : "",
								),
						),
					),
			],
		)
	},
})

const Open = { href: Schema.String }
const issueStyles = stylex.create({ list: { display: "contents" } })
const IssueMessage = UiSchema.TaggedEnum({ RemoveUnavailableAccounts: {} })
const IssueEvent = UiSchema.TaggedEnum({ Changed: { workspace: Workspace } })

export const SessionWorkspaceIssues = Html.component({
	name: "SessionWorkspaceIssues",
	props: Schema.Struct({
		error: Schema.NullOr(Schema.String),
		workspace: Workspace,
		gone: Schema.Boolean,
		failed: Schema.Boolean,
		unboundServers: Schema.Array(Schema.String),
	}),
	model: Schema.Null,
	message: IssueMessage,
	events: IssueEvent,
	restore: false,
}).make({
	init: () => null,
	update: ($) => {
		const { workspace, unboundServers } = $.props
		return $.emit(
			IssueEvent.Changed({
				workspace: {
					...workspace,
					explicit: Object.fromEntries(
						Object.entries(workspace.explicit).filter(([name]) => !unboundServers.includes(name)),
					),
				},
			}),
		)
	},
	view: (h) => {
		const { error, gone, failed, unboundServers } = h.props
		return h.div
			.attrs(sx(issueStyles.list))
			.children(
				error === null ? null : Callout(h, "error", [error]),
				gone
					? Callout(h, "error", [
							"A vault or credential chosen above is no longer available. Remove or replace it to start the session.",
						])
					: null,
				unboundServers.length === 0
					? null
					: Callout(h, "error", [
							"A selected account’s server is missing from this Agent version.",
							Button(h, { size: "sm", variant: "ghost" })
								.on("click", IssueMessage.RemoveUnavailableAccounts())
								.children("Remove unavailable account"),
						]),
				failed
					? Callout(h, "error", [
							"A vault or credential chosen above could not be checked. Retry it, or remove it, to start the session.",
						])
					: null,
			)
	},
})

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
				customizedTools: Schema.Boolean,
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
					"Setup from ",
					link(`/sessions/${encodeURIComponent(workspace.sessionId)}`, workspace.title),
					": its agent, environment and resources. Its files are not copied; to keep them, fork that session with checkfu sessions fork. Add a task for the new session.",
				),
				workspace.repositoryAccess
					? h.p.children("Enter a fresh token for each private repository.")
					: null,
				workspace.credentialReview
					? h.p.children("Review connections and choose Vaults for machine access.")
					: null,
				workspace.customizedTools
					? h.p.children("The saved Agent’s tools and connections apply to this draft.")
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
									.children("Try again"),
				])
	},
})

const DraftReturn = UiSchema.TaggedEnum({ Open: { href: Schema.String } })

export const SessionDraftReturn = Html.component({
	name: "SessionDraftReturn",
	props: Schema.Struct({ from: Schema.String }),
	model: Schema.Null,
	message: DraftReturn,
	events: DraftReturn,
	restore: false,
}).make({
	init: () => null,
	update: ($, message) => $.emit(message),
	view: (h) => {
		const { from } = h.props
		const origin = from.startsWith("/files?")
			? { href: from, label: "Files" }
			: automationRunOrigin(from)
		const href = origin?.href ?? "/sessions"
		return routeLink(h, href, DraftReturn.Open({ href })).children(origin?.label ?? "Sessions")
	},
})
