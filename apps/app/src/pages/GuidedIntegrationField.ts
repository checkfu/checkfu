import type { forms } from "@checkfu/integrations/validate"
import { Field, Input, Select } from "@checkfu/ui/controls"
import type { Html } from "effect/ui/html"

type GuidedField = (typeof forms.channel.fields)[number]

export function GuidedIntegrationField<M>(
	h: Html.H<M>,
	field: GuidedField,
	{
		id,
		name,
		required = field.required === true,
	}: { readonly id: string; readonly name: string; readonly required?: boolean },
) {
	return Field(
		h,
		{
			id,
			label: field.label,
			...(field.help === undefined ? {} : { description: field.help }),
		},
		(attrs) => {
			const input = { ...attrs, name, ...(required ? { required: "" } : {}) }
			return field.options === undefined
				? [
						Input(h).attrs({
							...input,
							...(field.placeholder === undefined ? {} : { placeholder: field.placeholder }),
						}),
					]
				: [
						Select(h)
							.attrs(input)
							.children(
								h.option.attr("value", "").children("Choose a value"),
								field.options.map(({ value, label }) =>
									h.option.key(value).attr("value", value).children(label),
								),
							),
					]
		},
	).key(field.id)
}
