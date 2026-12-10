import { Field, Select } from "@checkfu/ui/controls"
import type { Html } from "effect/ui/html"
import type { CredentialChoice } from "../model-provider-credentials.ts"

export function workflowDecisionCredential<M>(
	h: Html.H<M>,
	id: string,
	current: string | undefined,
	credentials: ReadonlyArray<CredentialChoice>,
	busy: boolean,
	edit: (credential: string | undefined) => M,
) {
	return Field(h, { id, label: "Decision credential" }, (attrs) => [
		Select(h)
			.attrs(attrs)
			.value(current ?? "")
			.disabled(busy)
			.on("change", ({ value }) =>
				value === ""
					? edit(undefined)
					: credentials.some(({ id }) => id === value)
						? edit(value)
						: undefined,
			)
			.children(
				h.option.attr("value", "").children("Deployment credential"),
				current !== undefined && !credentials.some(({ id }) => id === current)
					? h.option.attr("value", current).children("Saved credential unavailable")
					: null,
				credentials.map(({ id, display_name }) =>
					h.option.key(id).attr("value", id).children(display_name),
				),
			),
	])
}
