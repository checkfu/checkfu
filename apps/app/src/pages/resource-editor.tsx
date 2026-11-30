import * as stylex from "@stylexjs/stylex"
import { ui } from "@checkfu/ui/layout-styles"
import { color, radius, space } from "@checkfu/ui/tokens.stylex"
import { Button } from "@checkfu/ui/button"
import { PlusIcon, XIcon } from "lucide-react"
import { lazy, Suspense } from "react"
import type * as React from "react"
import { RESOURCE_LABELS, emptyDraft } from "../session-resources.ts"
import type { ResourceType } from "../session-resources.ts"
import type { MountCheck, ResourceDraftRow } from "./resource-checks.ts"

const styles = stylex.create({
	stack: {
		display: "flex",
		flexDirection: "column",
		rowGap: space.lg,
	},
	resourceCard: {
		display: "flex",
		flexDirection: "column",
		rowGap: space.lg,
		borderRadius: radius.lg,
		borderStyle: "solid",
		borderWidth: 1,
		borderColor: color.border,
		padding: space.lg,
	},
	toolbar: {
		display: "flex",
		alignItems: "center",
		justifyContent: "space-between",
	},
	row: {
		display: "flex",
		flexWrap: "wrap",
		gap: space.md,
	},
})

const ResourceFields = lazy(() => import("./resource-fields.tsx"))

export function ResourcesEditor({
	drafts,
	checks,
	mountErrors,
	onChange,
	repositoryTokens = true,
}: {
	readonly drafts: ReadonlyArray<ResourceDraftRow>
	readonly checks: ReadonlyMap<string, MountCheck>
	readonly mountErrors: ReadonlyMap<string, string>
	readonly onChange: (drafts: ReadonlyArray<ResourceDraftRow>) => void
	readonly repositoryTokens?: boolean
}): React.JSX.Element {
	const types: ReadonlyArray<Exclude<ResourceType, "file">> = [
		"github_repository",
		"memory_store",
		"artifact",
		"skill",
	]
	return (
		<div {...stylex.props(styles.stack)}>
			<div>
				<h2 {...stylex.props(ui.label)}>Resources</h2>
				<p {...stylex.props(ui.controlHint)}>
					Mounted in the workspace: repositories under /workspace, memory under /mnt/memory,
					artifact files under /mnt/artifacts and skills under /mnt/skills.
				</p>
			</div>
			{drafts.map((draft, index) => (
				<div key={draft.key} {...stylex.props(styles.resourceCard)}>
					<div {...stylex.props(styles.toolbar)}>
						<span {...stylex.props(ui.label)}>{RESOURCE_LABELS[draft.type]}</span>
						<Button
							variant="ghost"
							size="icon-sm"
							aria-label={`Remove ${RESOURCE_LABELS[draft.type].toLowerCase()}`}
							onClick={() => onChange(drafts.filter((_, at) => at !== index))}
						>
							<XIcon {...stylex.props(ui.icon)} />
						</Button>
					</div>
					<Suspense fallback={<p role="status">Loading resource settings…</p>}>
						<ResourceFields
							draft={draft}
							check={checks.get(draft.key)}
							mountError={mountErrors.get(draft.key)}
							repositoryTokens={repositoryTokens}
							onChange={(next) => onChange(drafts.with(index, { ...next, key: draft.key }))}
						/>
					</Suspense>
				</div>
			))}
			<div {...stylex.props(styles.row)}>
				{types.map((type) => (
					<Button
						key={type}
						variant="outline"
						size="sm"
						onClick={() => onChange([...drafts, { ...emptyDraft(type), key: crypto.randomUUID() }])}
					>
						<PlusIcon {...stylex.props(ui.icon, ui.smallIcon)} /> {RESOURCE_LABELS[type]}
					</Button>
				))}
			</div>
		</div>
	)
}
