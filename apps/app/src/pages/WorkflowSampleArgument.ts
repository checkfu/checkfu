import { MAX_AUTOMATION_TEMPLATE_LENGTH } from "@checkfu/sdk/Schemas"
import { Field, Select } from "@checkfu/ui/controls"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import * as stylex from "@stylexjs/stylex"
import type { Schema } from "effect"
import type { Html } from "effect/ui/html"

export interface WorkflowSampleField {
	readonly path: string
	readonly value: Schema.Json
}

const styles = stylex.create({ fields: { display: "grid", gap: space.sm } })

export const workflowArgumentFields = <M>(
	h: Html.H<M>,
	fields: ReadonlyArray<ReturnType<typeof workflowSampleArgument<M>> | null>,
) => h.div.attrs(sx(styles.fields)).children(fields)

export const setArgument = (
	group: Schema.JsonObject | undefined,
	key: string,
	value: Schema.Json | undefined,
): Schema.JsonObject => {
	const entries = Object.entries<Schema.Json>(group ?? {}).filter(([name]) => name !== key)
	if (value !== undefined) {
		entries.push([key, value])
	}
	return Object.fromEntries(entries)
}

const sampleValueType = (value: Schema.Json): string =>
	value === null ? "null" : Array.isArray(value) ? "array" : typeof value

export function workflowSampleArgument<M>(
	h: Html.H<M>,
	{
		id,
		label,
		current,
		samples,
		busy,
		edit,
	}: {
		readonly id: string
		readonly label: string
		readonly current: Schema.Json | undefined
		readonly samples: ReadonlyArray<WorkflowSampleField>
		readonly busy: boolean
		readonly edit: (reference: string | undefined) => M | undefined
	},
) {
	const selected = samples.find(({ path }) => current === `{{${path}}}`)?.path ?? ""
	return Field(h, { id, label }, (attrs) => [
		Select(h)
			.attrs(attrs)
			.value(selected)
			.disabled(busy || samples.length === 0)
			.on("change", ({ value }) => {
				if (value === "" ? selected === "" : !samples.some(({ path }) => path === value)) {
					return undefined
				}
				return edit(value === "" ? undefined : `{{${value}}}`)
			})
			.children(
				h.option
					.attr("value", "")
					.children(
						selected !== ""
							? "Clear sample mapping"
							: samples.length === 0
								? "No matching sample fields"
								: "Select a sample field",
					),
				samples.map(({ path, value }) =>
					h.option
						.key(path)
						.attr("value", path)
						.children(`${path} · ${sampleValueType(value)}`),
				),
			),
	])
}

export function workflowPromptSample<M>(
	h: Html.H<M>,
	field: string,
	prompt: string,
	samples: ReadonlyArray<WorkflowSampleField>,
	busy: boolean,
	edit: (prompt: string) => M,
) {
	if (samples.length === 0) {
		return null
	}
	const prefix = prompt === "" || /\s$/u.test(prompt) ? prompt : prompt + " "
	return workflowSampleArgument(h, {
		id: `${field}-prompt-sample`,
		label: "Add a sample field to the prompt",
		current: undefined,
		samples: samples.filter(
			({ path }) => prefix.length + path.length + 4 <= MAX_AUTOMATION_TEMPLATE_LENGTH,
		),
		busy,
		edit: (reference) => (reference === undefined ? undefined : edit(prefix + reference)),
	})
}
