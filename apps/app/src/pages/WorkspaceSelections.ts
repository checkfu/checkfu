import { Button, Callout, Field, Select } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import type { Component } from "effect/ui"
import type { Html } from "effect/ui/html"
import type { WorkspaceItem } from "../effect-ui/WorkspaceData.ts"
import { namedOptions } from "../option-labels.ts"
import type { WorkspaceNameFinder } from "./WorkspaceNameFinder.ts"

export const chosenItem = (items: ReadonlyArray<WorkspaceItem>, chosen: string | null) =>
	chosen === null ? items[0] : items.find(({ id }) => id === chosen)

export function workspaceChoice<M>(
	h: Html.H<M>,
	FindWorkspace: ReturnType<typeof Component.lazy<typeof WorkspaceNameFinder>>,
	kind: "agent" | "environment",
	items: ReadonlyArray<WorkspaceItem>,
	selected: string,
	list: {
		readonly more: boolean
		readonly waiting: boolean
		readonly error?: string | undefined
		/** What applies while nothing is chosen, where a choice is not required. */
		readonly none?: string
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
	const options = namedOptions(
		choices.map((item) => ({ id: item.id, label: title(item), name: item.name })),
	)
	const unavailable = selected !== "" && !options.some(({ id }) => id === selected)
	const selectionError =
		selection?.error ??
		(unavailable && !list.waiting && list.error === undefined && !selection?.checking
			? `The selected ${kind} is no longer available. Choose another.`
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
							.children(list.none ?? `Choose an ${kind}`),
						unavailable
							? h.option
									.attr("value", selected)
									.children(selection?.checking ? `Checking ${kind}…` : selected)
							: null,
						options.map(({ id, label }) => h.option.key(id).attr("value", id).children(label)),
					),
			],
		),
		list.more || items.length > 1
			? FindWorkspace(h, {
					key: kind,
					props: { kind, selected },
					onEmit: { Selected: ({ id }) => actions.select(id) },
				})
			: null,
		selection?.error !== undefined
			? Button(h, { size: "sm", variant: "outline" })
					.disabled(selection.checking)
					.on("click", selection.retry)
					.children(`Retry selected ${kind}`)
			: null,
		list.error === undefined
			? null
			: Callout(h, "error", [
					list.error,
					" ",
					Button(h, { size: "sm", variant: "outline" })
						.on("click", actions.retry)
						.children("Try again"),
				]),
		list.more && list.error === undefined
			? Button(h, { size: "sm", variant: "outline" })
					.disabled(list.waiting)
					.on("click", actions.more)
					.children(`Load more ${kind}s`)
			: null,
		list.waiting
			? h.p.attrs({ role: "status", ...sx(ui.controlHint) }).children(`Loading ${kind}s…`)
			: null,
	]
}
