import { Button } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, radius, space } from "@checkfu/ui/tokens.stylex"
import { Component } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Plus } from "../effect-ui/Collection.ts"
import { addKinds } from "../effect-ui/WorkspaceData.ts"
import type { AddKind, MountStatus, ResourceRow } from "../effect-ui/WorkspaceData.ts"
import { RESOURCE_LABELS } from "../session-resources.ts"

const styles = stylex.create({
	stack: { display: "flex", flexDirection: "column", gap: space.lg },
	card: {
		display: "flex",
		flexDirection: "column",
		gap: space.lg,
		borderRadius: radius.lg,
		borderStyle: "solid",
		borderWidth: 1,
		borderColor: color.border,
		padding: space.lg,
	},
	toolbar: { display: "flex", alignItems: "center", justifyContent: "space-between" },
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
			h.div
				.key(draft.key)
				.attrs(sx(styles.card))
				.children(
					h.div
						.attrs(sx(styles.toolbar))
						.children(
							h.span.attrs(sx(ui.label)).children(RESOURCE_LABELS[draft.type]),
							Button(h, { size: "icon-sm", variant: "ghost" })
								.attr("aria-label", `Remove ${RESOURCE_LABELS[draft.type].toLowerCase()}`)
								.on("click", options.remove(draft.key))
								.children(h.span.attr("aria-hidden", "true").children("×")),
						),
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
						},
					}),
				),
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
