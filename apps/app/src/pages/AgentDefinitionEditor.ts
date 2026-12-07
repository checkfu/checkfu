import { CopyButton } from "@checkfu/ui/clipboard"
import { Button, Field, Textarea } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Schema } from "effect"
import { draftOf } from "../agent-draft.ts"
import type { AgentDraft } from "../agent-draft.ts"
import { bodyOf, editSourceBody } from "../agent-draft-write.ts"
import { loadAgentSource, readAgentSource } from "../agent-source.ts"
import { agentStyles } from "../agent-styles.ts"
import { color, font } from "@checkfu/ui/tokens.stylex"
import * as stylex from "@stylexjs/stylex"

export const formYaml = async (draft: AgentDraft, editing: boolean) =>
	(await loadAgentSource()).agentDefinitionYaml(editing ? editSourceBody(draft) : bodyOf(draft))

export const parseFormYaml = async (text: string) => {
	const reading = readAgentSource(await loadAgentSource(), text)
	return {
		draft: reading.body === undefined ? null : draftOf(reading.body),
		error: reading.error ?? null,
	}
}

const styles = stylex.create({
	editorField: { position: "relative" },
	editorCopy: { position: "absolute", insetInlineEnd: 0, insetBlockStart: 0 },
	editor: {
		maxHeight: "32rem",
		minHeight: "16rem",
		resize: "vertical",
		backgroundColor: `color-mix(in oklab, ${color.muted} 25%, transparent)`,
		fontFamily: font.mono,
		fontSize: font.sm,
		lineHeight: "1.25rem",
	},
})

const Message = UiSchema.TaggedEnum({
	Changed: { text: Schema.String },
	Discarded: {},
})

export const AgentDefinitionEditor = Html.component({
	name: "AgentDefinitionEditor",
	props: Schema.Struct({
		text: Schema.String,
		error: Schema.NullOr(Schema.String),
		copyable: Schema.Boolean,
	}),
	model: Schema.Null,
	message: Message,
	events: Message,
	restore: false,
}).make({
	init: () => null,
	update: ($, message) => $.emit(message),
	view: (h) => {
		const { text, error } = h.props
		return h.div.attrs(sx(agentStyles.fields)).children(
			h.div.attrs(sx(styles.editorField)).children(
				Field(
					h,
					{
						id: "agent-definition",
						label: "Agent definition",
						description: "Paste YAML, JSON, or Markdown frontmatter for checkfu apply.",
						...(error === null ? {} : { error }),
					},
					(attrs) => [
						Textarea(h, { style: styles.editor, invalid: error !== null })
							.attrs({ ...attrs, rows: "12", spellcheck: "false", autocapitalize: "off" })
							.value(text)
							.on("input", ({ value }) => Message.Changed({ text: value })),
					],
				),
				h.props.copyable
					? h.div
							.attrs({ title: "Copy draft definition", ...sx(styles.editorCopy) })
							.children(CopyButton(h, { props: { value: text, label: "Copy draft definition" } }))
					: null,
			),
			error === null
				? null
				: h.div
						.attrs(sx(agentStyles.row))
						.children(
							Button(h, { type: "button", size: "sm", variant: "outline" })
								.on("click", Message.Discarded())
								.children("Discard invalid YAML"),
							h.p.attrs(sx(ui.hint)).children("Return to your last valid draft."),
						),
		)
	},
})
