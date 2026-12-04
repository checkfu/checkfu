import { Chip } from "@checkfu/ui/collection"
import { Button, Callout } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import { UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Schema } from "effect"
import { AUTOMATION_SCOPE_CHANGED } from "../../session-scope.ts"
import { actionLink, CollectionError, routeLink } from "../effect-ui/Collection.ts"

const styles = stylex.create({
	row: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: space.md },
})
const signIn = <M>(h: Html.H<M>) =>
	h.a
		.attrs({ href: "/sign-in", rel: "noopener noreferrer", target: "_blank", ...sx(ui.underlined) })
		.children("Sign in (new tab)")

const Events = UiSchema.TaggedEnum({ Link: { href: Schema.String } })

export const RequestedAutomationRun = Html.component({
	name: "RequestedAutomationRun",
	props: Schema.Struct({
		label: Schema.String,
		result: Schema.NullOr(
			Schema.Tuple([Schema.String, Schema.Literals(["blue", "green", "yellow", "red", "gray"])]),
		),
		failed: Schema.Boolean,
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
		const { label, result, failed, sessionHref, runHref, problem } = h.props
		const link = (href: string, text: string) =>
			routeLink(h, href, Events.Link({ href })).attrs(sx(ui.underlined)).children(text)
		return Callout(h, failed ? "error" : "info", [
			h.div
				.attrs({ role: "group", "aria-label": "Latest requested run", ...sx(styles.row) })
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

const Recovery = UiSchema.TaggedEnum({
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
		Discard: ($) => $.emit(Recovery.Discard()),
	},
	view: (h) => {
		const { recovery, canDiscard, busy } = h.props
		return h.div.children(
			recovery === null
				? null
				: Callout(h, "error", [
						h.p.children(
							recovery === "signed-out"
								? "Your session expired. Sign in again, then retry here to recover the original run."
								: AUTOMATION_SCOPE_CHANGED,
						),
						recovery === "signed-out" ? signIn(h) : null,
					]),
			canDiscard
				? Button(h, { size: "sm", variant: "ghost" })
						.disabled(busy)
						.on("click", Recovery.Discard())
						.children("Discard pending run")
				: null,
		)
	},
})
