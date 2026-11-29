import { Button } from "@checkfu/ui/button"
import { PlusIcon, XIcon } from "lucide-react"
import { lazy, Suspense } from "react"
import type * as React from "react"
import { RESOURCE_LABELS, emptyDraft } from "../session-resources.ts"
import type { ResourceType } from "../session-resources.ts"
import type { MountCheck, ResourceDraftRow } from "./resource-checks.ts"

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
		<div className="space-y-3">
			<div>
				<h2 className="text-sm font-medium">Resources</h2>
				<p className="text-control text-muted-foreground">
					Mounted in the workspace: repositories under /workspace, memory under /mnt/memory,
					artifact files under /mnt/artifacts and skills under /mnt/skills.
				</p>
			</div>
			{drafts.map((draft, index) => (
				<div key={draft.key} className="space-y-3 rounded-lg border p-3">
					<div className="flex items-center justify-between">
						<span className="text-sm font-medium">{RESOURCE_LABELS[draft.type]}</span>
						<Button
							variant="ghost"
							size="icon-sm"
							aria-label={`Remove ${RESOURCE_LABELS[draft.type].toLowerCase()}`}
							onClick={() => onChange(drafts.filter((_, at) => at !== index))}
						>
							<XIcon />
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
			<div className="flex flex-wrap gap-2">
				{types.map((type) => (
					<Button
						key={type}
						variant="outline"
						size="sm"
						onClick={() => onChange([...drafts, { ...emptyDraft(type), key: crypto.randomUUID() }])}
					>
						<PlusIcon /> {RESOURCE_LABELS[type]}
					</Button>
				))}
			</div>
		</div>
	)
}
