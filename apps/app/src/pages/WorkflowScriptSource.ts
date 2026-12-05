import { MAX_AUTOMATION_CODE_LENGTH } from "@checkfu/sdk/Schemas"
import { Field, Textarea } from "@checkfu/ui/controls"
import { font } from "@checkfu/ui/tokens.stylex"
import { Html } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"

export const ScriptSourceInput = Html.ref("AutomationWorkflow.scriptSource", "textarea")
const styles = stylex.create({ source: { fontFamily: font.mono, minHeight: "8rem" } })

export function workflowScriptSource<M>(
	h: Html.H<M>,
	id: string,
	value: string,
	description: string,
	error: string | undefined,
	busy: boolean,
	edit: (value: string) => M,
) {
	return Field(
		h,
		{
			id: `workflow-${id}-script`,
			label: "JavaScript",
			description,
			...(error === undefined ? {} : { error }),
		},
		(attrs) => [
			Textarea(h, { invalid: error !== undefined, style: styles.source })
				.ref(ScriptSourceInput.at(id))
				.attrs({
					...attrs,
					rows: "6",
					maxlength: String(MAX_AUTOMATION_CODE_LENGTH),
					spellcheck: "false",
					autocapitalize: "off",
				})
				.value(value)
				.disabled(busy)
				.on("input", ({ value }) => edit(value)),
		],
	)
}
