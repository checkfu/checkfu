import { Button } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import { Component } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Plus } from "../effect-ui/Collection.ts"
import { addKinds } from "../effect-ui/WorkspaceData.ts"
import type { AddKind, MountStatus, ResourceRow } from "../effect-ui/WorkspaceData.ts"
import { RESOURCE_LABELS } from "../session-resources.ts"

const styles = stylex.create({
	stack: { display: "flex", flexDirection: "column", gap: space.lg },
	row: { display: "flex", flexWrap: "wrap", gap: space.md },
})

type ResourceChecks = ReadonlyMap<string, MountStatus>
const WorkspaceResourceRow = Component.lazy("WorkspaceResourceRow", () =>
	import("./WorkspaceResourceRow.ts").then(({ WorkspaceResourceRow }) => WorkspaceResourceRow),
)

export function WorkspaceResources<M>(
	h: Html.H<M>,
	drafts: ReadonlyArray<ResourceRow>,
	checks: ResourceChecks,
	errors: ReadonlyMap<string, string>,
	options: {
		readonly tokens: boolean
		readonly add: (kind: AddKind) => M
		readonly change: (row: ResourceRow) => M
		readonly remove: (key: string) => M
		readonly retry: M
		readonly openMemory: M
	},
) {
	return h.div.attrs(sx(styles.stack)).children(
		h.div.children(
			h.h2.attrs(sx(ui.label)).children("Resources"),
			h.p
				.attrs(sx(ui.controlHint))
				.children(
					"Mounted in the workspace: repositories under /workspace, memory under /mnt/memory, artifact files under /mnt/artifacts and skills under /mnt/skills.",
				),
		),
		drafts.map((draft) =>
			WorkspaceResourceRow(h, {
				key: draft.key,
				props: {
					draft,
					check: checks.get(draft.key) ?? null,
					error: errors.get(draft.key) ?? null,
					tokens: options.tokens,
				},
				onEmit: {
					Edited: ({ row }) => options.change(row),
					Retry: () => options.retry,
					OpenMemory: () => options.openMemory,
					Removed: () => options.remove(draft.key),
				},
				fallback: () =>
					Button(h, { size: "sm", variant: "ghost" })
						.on("click", options.remove(draft.key))
						.children(`Remove ${RESOURCE_LABELS[draft.type].toLowerCase()}`),
			}),
		),
		h.div
			.attrs(sx(styles.row))
			.children(
				addKinds.map((type) =>
					Button(h, { size: "sm", variant: "outline" })
						.key(type)
						.on("click", options.add(type))
						.children(Plus(h), RESOURCE_LABELS[type]),
				),
			),
	)
}
