import { Button, Callout, Field, Select } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import type { Html } from "@effect/ui/html"
import type { WorkspaceItem } from "../effect-ui/WorkspaceData.ts"
import { distinctOptionLabels } from "../option-labels.ts"

export const chosenItem = (items: ReadonlyArray<WorkspaceItem>, chosen: string | null) =>
	chosen === null ? items[0] : items.find(({ id }) => id === chosen)

export function namedOptions(
	options: ReadonlyArray<{ readonly id: string; readonly label: string }>,
) {
	const choices = options.map(({ id, label }) => ({
		id,
		text: label.replaceAll(/[\t\n\f\r ]+/gu, " ").trim(),
	}))
	const labelFor = distinctOptionLabels(choices)
	return choices.map((choice) => ({ id: choice.id, label: labelFor(choice) }))
}

export function workspaceChoice<M>(
	h: Html.H<M>,
	kind: "agent" | "environment",
	items: ReadonlyArray<WorkspaceItem>,
	selected: string,
	list: {
		readonly more: boolean
		readonly waiting: boolean
		readonly error?: string | undefined
	},
	actions: {
		readonly select: (id: string) => M
		readonly more: M
		readonly retry: M
	},
	selection?: {
		readonly checking: boolean
		readonly error: string | undefined
		readonly retry: M
		readonly pinnedVersion?: number | undefined
	},
) {
	const label = kind === "agent" ? "Agent" : "Environment"
	const title = (item: WorkspaceItem) =>
		kind === "agent" && item.version !== null
			? `${item.name} v${item.version}${item.model === undefined ? "" : ` (${item.model})`}`
			: item.name
	const pinnedVersion = selection?.pinnedVersion
	const choices =
		pinnedVersion === undefined
			? items
			: items.filter(({ id, version }) => id !== selected || version === pinnedVersion)
	const options = namedOptions(choices.map((item) => ({ id: item.id, label: title(item) })))
	const unavailable = selected !== "" && !options.some(({ id }) => id === selected)
	const noun = label.toLowerCase()
	const selectionError =
		selection?.error ??
		(unavailable && !list.waiting && list.error === undefined && !selection?.checking
			? `The selected ${noun} is no longer available. Choose another.`
			: undefined)
	return [
		Field(
			h,
			{
				id: `workspace-${kind}`,
				label,
				...(selectionError === undefined ? {} : { error: selectionError }),
			},
			(attrs) => [
				Select(h)
					.attrs(attrs)
					.attr("aria-busy", selection?.checking ? "true" : undefined)
					.value(selected)
					.on("change", ({ value }) => actions.select(value))
					.children(
						h.option
							.attrs({ value: "", disabled: "", selected: selected === "" ? "" : undefined })
							.children(`Choose an ${noun}`),
						unavailable
							? h.option
									.attr("value", selected)
									.children(selection?.checking ? `Checking ${noun}…` : selected)
							: null,
						options.map(({ id, label }) => h.option.key(id).attr("value", id).children(label)),
					),
			],
		),
		selection?.error !== undefined
			? Button(h, { size: "sm", variant: "outline" })
					.disabled(selection.checking)
					.on("click", selection.retry)
					.children(`Retry selected ${noun}`)
			: null,
		list.error === undefined
			? null
			: Callout(h, "error", [
					list.error,
					" ",
					Button(h, { size: "sm", variant: "outline" })
						.on("click", actions.retry)
						.children("Retry"),
				]),
		list.more && list.error === undefined
			? Button(h, { size: "sm", variant: "outline" })
					.disabled(list.waiting)
					.on("click", actions.more)
					.children(`Load more ${noun}s`)
			: null,
		list.waiting
			? h.p.attrs({ role: "status", ...sx(ui.controlHint) }).children(`Loading ${noun}s…`)
			: null,
	]
}
