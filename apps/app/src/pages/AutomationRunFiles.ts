import { sx } from "@checkfu/ui/sx"
import { color, font, radius, space } from "@checkfu/ui/tokens.stylex"
import { Component, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Schema } from "effect"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { ReadOutputs, ReadRunSessionStatus, SessionKey } from "../effect-ui/SessionData.ts"

const SessionOutput = Component.lazy("SessionOutput", () =>
	import("./SessionOutput.ts").then((module) => module.SessionOutput),
)
const styles = stylex.create({
	files: { border: `1px solid ${color.border}`, borderRadius: radius.lg, padding: space.xl },
	summary: { cursor: "pointer", fontSize: font.sm, fontWeight: 500 },
	fileBody: { paddingTop: space.lg },
})
const Message = UiSchema.TaggedEnum({ Toggle: { open: Schema.Boolean } })

export const AutomationRunFiles = Html.component({
	name: "AutomationRunFiles",
	props: Schema.Struct({
		...SessionKey,
		turn: Schema.optionalKey(Schema.Int),
		step: Schema.optionalKey(Schema.String),
	}),
	model: Schema.Boolean,
	message: Message,
	restore: false,
	queries: {
		output: {
			query: ReadOutputs,
			args: ({ model, props: { sessionId } }) => (model ? { sessionId } : undefined),
			dropPrevious: true,
		},
		activity: {
			query: ReadRunSessionStatus,
			args: ({ model, props: { sessionId, turn } }) =>
				model && turn === undefined ? { sessionId } : undefined,
			dropPrevious: true,
		},
	},
})
	.make({
		init: () => false,
		update: { Toggle: (_, { open }) => open },
		view: (h, open) => {
			const { sessionId, step, turn } = h.props
			const title = step === undefined ? "Saved files" : `Saved files from ${step}`
			return h.details
				.attrs({
					"aria-label": step === undefined ? "Saved session files" : title,
					open: open ? "" : undefined,
					...sx(styles.files),
				})
				.on("toggle", ({ open }) => Message.Toggle({ open }))
				.children(
					h.summary.attrs(sx(styles.summary)).children(title),
					!open
						? null
						: h.div.attrs(sx(styles.fileBody)).children(
								SessionOutput(h, {
									props: {
										sessionId,
										turn: turn ?? valueOf(h.queries.activity)?.captureTurn ?? 0,
										recovery: 0,
										output: valueOf(h.queries.output),
										problem: errorOf(h.queries.output),
										waiting: h.queries.output.waiting,
										heading: null,
									},
									fallback: () => h.p.attr("role", "status").children("Loading saved files…"),
								}),
							),
				)
		},
	})
	.pipe(Component.provide([ReadOutputs.layer, ReadRunSessionStatus.layer]))
