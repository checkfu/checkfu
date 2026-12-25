import { Button, Callout } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Schema } from "effect"
import { errorMessage } from "../api.ts"
import { FocusOnMount } from "../effect-ui/FocusOnMount.ts"
import { RefreshSession, SessionKey } from "../effect-ui/SessionData.ts"
import { sessionPanels } from "../session-panel-api.ts"
import { SessionVersionFilter } from "./SessionVersionFilter.ts"

const styles = stylex.create({
	stack: { display: "flex", flexDirection: "column", rowGap: space.md },
	summary: { cursor: "pointer", fontWeight: 500 },
})

const Moved = Schema.Struct({ version: Schema.Int, left: Schema.Array(Schema.String) })
const Message = UiSchema.TaggedEnum({
	Toggle: { open: Schema.Boolean },
	Choose: { version: Schema.NullOr(Schema.Int) },
	Move: {},
	Moved: { moved: Moved },
	Refused: { error: Schema.String },
	Outdated: {},
	SignedOut: {},
})

const focusOutcome = FocusOnMount({ enabled: true, onlyWhenUnfocused: true })

class MoveSession extends Command.Service<MoveSession>()("dashboard/MoveSessionVersion", {
	args: { ...SessionKey, version: Schema.Int },
	success: Message,
}) {
	static readonly layer = this.toLayer(({ sessionId, version }) =>
		Effect.promise(async () => {
			try {
				const { removed_resources = [] } = await sessionPanels.moveToVersion(sessionId, version)
				return Message.Moved({
					moved: { version, left: removed_resources.map(({ name }) => name) },
				})
			} catch (error) {
				return Message.Refused({ error: errorMessage(error) })
			}
		}),
	)
}

export const SessionVersionMove = Html.component({
	name: "SessionVersionMove",
	props: Schema.Struct({
		...SessionKey,
		agentId: Schema.String,
		version: Schema.Int,
		available: Schema.Boolean,
	}),
	model: Schema.Struct({
		open: Schema.Boolean,
		chosen: Schema.NullOr(Schema.Int),
		pending: Schema.Boolean,
		moved: Schema.NullOr(Moved),
		error: Schema.NullOr(Schema.String),
	}),
	message: Message,
	restore: false,
})
	.make({
		init: () => ({ open: false, chosen: null, pending: false, moved: null, error: null }),
		onPropsChange: (props, previous) =>
			props.version !== previous.version || (props.available && !previous.available)
				? Message.Outdated()
				: undefined,
		update: {
			Toggle: ($, { open }) => $.evolve({ open }),
			Choose: ($, { version }) => $.evolve({ chosen: version, moved: null, error: null }),
			Move: ($) => {
				const { props, model } = $
				return !props.available ||
					model.pending ||
					model.chosen === null ||
					model.chosen === props.version
					? model
					: $.evolve({ pending: true, moved: null, error: null }).run(
							MoveSession.make({ sessionId: props.sessionId, version: model.chosen }),
						)
			},
			Moved: ($, { moved }) =>
				$.evolve({ pending: false, chosen: null, moved }).run(
					RefreshSession.make({ sessionId: $.props.sessionId }),
				),
			Refused: ($, { error }) =>
				$.evolve({ pending: false, error }).run(
					RefreshSession.make({ sessionId: $.props.sessionId }),
				),
			Outdated: ($) => {
				const { moved } = $.model
				return $.evolve({
					error: null,
					moved: moved?.version === $.props.version ? moved : null,
				})
			},
			SignedOut: ($) => $.run(RefreshSession.make({ sessionId: $.props.sessionId })),
		},
		view: (h, { open, chosen, pending, moved, error }) => {
			const { agentId, version, available } = h.props
			return h.details
				.attrs(sx(styles.stack))
				.attr("open", open ? "" : undefined)
				.on("toggle", ({ open }) => Message.Toggle({ open }))
				.children(
					h.summary.attrs(sx(styles.summary)).children("Change agent version"),
					!open
						? null
						: h.form
								.attrs(sx(styles.stack))
								.on("submit", Message.Move())
								.children(
									h.p
										.attrs(sx(ui.hint))
										.children(
											"The conversation stays. From the next turn on, the session has the instructions, model, tools, Skills and memory stores of the version you choose. A model or tools chosen for this session stay.",
										),
									h.fieldset
										.attrs(sx(styles.stack))
										.disabled(pending || !available)
										.children(
											SessionVersionFilter(h, {
												props: {
													id: agentId,
													unset: "Choose a version",
													current: version,
													...(chosen === null ? {} : { version: chosen }),
												},
												onEmit: (event) =>
													event._tag === "Selected"
														? Message.Choose({ version: event.version })
														: Message.SignedOut(),
											}),
											Button(h, { size: "sm", type: "submit" })
												.disabled(chosen === null || chosen === version)
												.children(pending ? "Moving session…" : "Use from the next turn"),
										),
									available || error !== null
										? null
										: h.p
												.attrs(sx(ui.hint))
												.children("Finish the current turn before changing the agent version."),
									moved === null
										? null
										: h.p
												.attrs({ role: "status", tabindex: "-1", ...sx(ui.body) })
												.onMount(focusOutcome)
												.children(
													`Moved to version ${moved.version}.`,
													moved.left.length === 0
														? null
														: ` No longer mounted: ${moved.left.join(", ")}.`,
												),
									error === null
										? null
										: h.div
												.attr("tabindex", "-1")
												.onMount(focusOutcome)
												.children(Callout(h, "error", [error])),
								),
				)
		},
	})
	.pipe(Component.provide([MoveSession.layer, RefreshSession.layer]))
