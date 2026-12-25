import { AutomationRunStatus } from "@checkfu/sdk/AutomationRuns"
import { Chip } from "@checkfu/ui/collection"
import { Button, Callout } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import { Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Schema } from "effect"
import { AUTOMATION_SCOPE_CHANGED } from "../../session-scope.ts"
import { actionLink, CollectionError, routeLink } from "../effect-ui/Collection.ts"
import { FocusOnMount } from "../effect-ui/FocusOnMount.ts"
import { loadingPart } from "../effect-ui/loadingPart.ts"

const styles = stylex.create({
	row: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: space.md },
})
const signIn = <M>(h: Html.H<M>) =>
	h.a
		.attrs({ href: "/sign-in", rel: "noopener noreferrer", target: "_blank", ...sx(ui.underlined) })
		.children("Sign in (new tab)")

const Events = UiSchema.TaggedEnum({ Link: { href: Schema.String } })

const RequestedRun = Schema.Struct({
	run: Schema.Finite,
	status: Schema.NullOr(AutomationRunStatus),
	error: Schema.NullOr(Schema.Struct({ type: Schema.String, message: Schema.String })),
	waitMessage: Schema.NullOr(Schema.String),
})

const requestedRunMessage = ({ run, status, error, waitMessage }: typeof RequestedRun.Type) => {
	const label = `Run #${run}`
	switch (status) {
		case "failed":
			return `${label} ${error?.type === "agent_unavailable" ? "failed to start" : "failed"}.${error === null ? "" : ` ${error.message}`}`
		case "started":
			return label
		case "waiting": {
			const message = waitMessage ?? ""
			return `${label} is waiting.${message === "" ? "" : ` ${message}`}`
		}
		case "running":
			return `${label} is running.`
		case "succeeded":
			return `${label} completed.`
		case "skipped":
		case "cancelled":
			return `${label} ${status}.`
		default:
			return `${label} is queued.`
	}
}

export const RequestedAutomationRun = Html.component({
	name: "RequestedAutomationRun",
	props: Schema.Struct({
		...RequestedRun.fields,
		result: Schema.NullOr(
			Schema.Tuple([Schema.String, Schema.Literals(["blue", "green", "yellow", "red", "gray"])]),
		),
		sessionHref: Schema.NullOr(Schema.String),
		runHref: Schema.NullOr(Schema.String),
		problem: Schema.NullOr(CollectionError),
	}),
	model: Schema.Void,
	restore: false,
	message: Events,
	events: Events,
}).make({
	init: () => undefined,
	update: { Link: ($, { href }) => $.emit(Events.Link({ href })) },
	view: (h) => {
		const { status, result, sessionHref, runHref, problem } = h.props
		const label = requestedRunMessage(h.props)
		const failed = status === "failed"
		const link = (href: string, text: string) =>
			routeLink(h, href, Events.Link({ href })).attrs(sx(ui.underlined)).children(text)
		return Callout(h, failed ? "error" : "info", [
			h.div
				.attrs({
					role: "group",
					"aria-label": "Latest requested run",
					tabindex: "-1",
					...sx(styles.row),
				})
				.onMount(
					FocusOnMount({
						enabled: true,
						onlyWhenUnfocused: true,
						fromId: "automation-run-trigger",
					}),
				)
				.children(
					h.span
						.attr("role", failed ? undefined : "status")
						.attrs(sx(styles.row))
						.children(label, result === null ? null : Chip(h, result[0], result[1])),
					sessionHref === null
						? null
						: actionLink(h, sessionHref, Events.Link({ href: sessionHref }), "outline").children(
								"Open session",
							),
					runHref === null ? null : link(runHref, "View run"),
				),
			problem === null
				? null
				: h.p.children(problem.message, problem.signedOut ? [" ", signIn(h)] : null),
		])
	},
})

const SignIn = Component.lazy("AutomationRunSignIn", () =>
	import("./SignIn.ts").then(({ SignIn }) => SignIn),
)

const Recovery = UiSchema.TaggedEnum({
	Authenticated: {},
	Discard: {},
})

export const AutomationRunRecovery = Html.component({
	name: "AutomationRunRecovery",
	props: Schema.Struct({
		recovery: Schema.NullOr(Schema.Literals(["signed-out", "changed-scope"])),
		canDiscard: Schema.Boolean,
		busy: Schema.Boolean,
	}),
	model: Schema.Void,
	restore: false,
	message: Recovery,
	events: Recovery,
}).make({
	init: () => undefined,
	update: {
		Authenticated: ($) => $.emit(Recovery.Authenticated()),
		Discard: ($) => $.emit(Recovery.Discard()),
	},
	view: (h) => {
		const { recovery, canDiscard, busy } = h.props
		return h.div.children(
			recovery === "signed-out"
				? SignIn(h, {
						props: {
							embedded: true,
							idPrefix: "automation-run-sign-in",
							description: canDiscard
								? "Your pending run request is still here. After signing in, select Retry run to recover it."
								: "Sign in again to submit your run input.",
						},
						onEmit: { Authenticated: () => Recovery.Authenticated() },
						fallback: (result) => loadingPart(h, result, "sign-in"),
					})
				: recovery === "changed-scope"
					? Callout(h, "error", [AUTOMATION_SCOPE_CHANGED])
					: null,
			canDiscard
				? Button(h, { size: "sm", variant: "ghost" })
						.disabled(busy)
						.on("click", Recovery.Discard())
						.children("Discard pending run")
				: null,
		)
	},
})
