import { ARTIFACT_MOUNT_ROOT } from "@checkfu/sdk/PathSegment"
import { Button } from "@checkfu/ui/button"
import { Callout } from "@checkfu/ui/callout"
import { Field } from "@checkfu/ui/field"
import { Input, Select } from "@checkfu/ui/input"
import { useInfiniteQuery } from "@tanstack/react-query"
import { Link } from "@tanstack/react-router"
import { PlusIcon, XIcon } from "lucide-react"
import { lazy, Suspense } from "react"
import type * as React from "react"
import { choicesOf, OptionPicker } from "../option-picker.tsx"
import { artifactChoices, memoryStoreChoices } from "../queries.ts"
import { RESOURCE_LABELS, checkoutError, emptyDraft } from "../session-resources.ts"
import type { ResourceDraft, ResourceType } from "../session-resources.ts"
import type { MountCheck, ResourceDraftRow } from "./resource-checks.ts"

const SavedFileFields = lazy(() => import("./saved-file-fields.tsx"))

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
					<ResourceFields
						draft={draft}
						check={checks.get(draft.key)}
						mountError={mountErrors.get(draft.key)}
						repositoryTokens={repositoryTokens}
						onChange={(next) => onChange(drafts.with(index, { ...next, key: draft.key }))}
					/>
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

function ResourceFields({
	draft,
	check,
	mountError,
	onChange,
	repositoryTokens,
}: {
	readonly draft: ResourceDraft
	readonly check: MountCheck | undefined
	readonly mountError: string | undefined
	readonly onChange: (draft: ResourceDraft) => void
	readonly repositoryTokens: boolean
}): React.JSX.Element {
	switch (draft.type) {
		case "file":
			return (
				<Suspense fallback={<p role="status">Checking saved file…</p>}>
					<SavedFileFields draft={draft} check={check} onChange={onChange} />
				</Suspense>
			)
		case "github_repository": {
			const error = checkoutError(draft)
			return (
				<>
					<Field label="URL">
						<Input
							required
							placeholder="https://github.com/owner/repository"
							value={draft.url}
							onChange={(event) => onChange({ ...draft, url: event.target.value })}
						/>
					</Field>
					{repositoryTokens ? (
						<Field
							label="Token"
							description="Authenticates clone and fetch, and push on writable mounts. Never shown again."
						>
							<Input
								type="password"
								autoComplete="off"
								value={draft.token}
								onChange={(event) => onChange({ ...draft, token: event.target.value })}
							/>
						</Field>
					) : (
						<p className="text-sm text-muted-foreground">
							Scheduled runs use public repositories. Session repository tokens cannot be saved in
							an automation.
						</p>
					)}
					<Field
						label="Checkout"
						description="Use the default branch, a named branch, or a full commit ID. Tags are unsupported."
					>
						<Select
							value={draft.checkoutKind}
							onChange={(event) => {
								const kind = event.target.value
								if (kind === "default" || kind === "branch" || kind === "commit") {
									onChange({ ...draft, checkoutKind: kind, checkout: "" })
								}
							}}
						>
							<option value="default">Default branch</option>
							<option value="branch">Branch</option>
							<option value="commit">Commit</option>
						</Select>
					</Field>
					{draft.checkoutKind === "default" ? null : (
						<Field
							label={draft.checkoutKind === "branch" ? "Branch name" : "Commit ID"}
							error={error}
						>
							<Input
								required
								aria-invalid={error !== undefined}
								value={draft.checkout}
								onChange={(event) => onChange({ ...draft, checkout: event.target.value })}
							/>
						</Field>
					)}
					<label className="flex items-center gap-2 text-control">
						<input
							type="checkbox"
							checked={draft.access === "read_only"}
							onChange={(event) =>
								onChange({ ...draft, access: event.target.checked ? "read_only" : "read_write" })
							}
						/>
						Read-only
					</label>
					<Field label="Mount path" description="Defaults to /workspace/<repository>.">
						<Input
							className="font-mono"
							value={draft.mountPath}
							onChange={(event) => onChange({ ...draft, mountPath: event.target.value })}
						/>
					</Field>
				</>
			)
		}
		case "memory_store":
			return (
				<>
					<MemoryStorePicker
						chosen={draft.memoryStoreId}
						check={check}
						onChange={(memoryStoreId) => onChange({ ...draft, memoryStoreId })}
					/>
					<Field label="Access">
						<Select
							value={draft.access}
							onChange={(event) =>
								onChange({
									...draft,
									access: event.target.value === "read_only" ? "read_only" : "read_write",
								})
							}
						>
							<option value="read_write">Read and write</option>
							<option value="read_only">Read only</option>
						</Select>
					</Field>
					<Field label="Instructions" description="How this session should use the store.">
						<Input
							value={draft.instructions}
							onChange={(event) => onChange({ ...draft, instructions: event.target.value })}
						/>
					</Field>
				</>
			)
		case "artifact":
		case "skill":
			return (
				<>
					<ArtifactPicker
						skill={draft.type === "skill"}
						chosen={draft.artifactId}
						check={check}
						onChange={(artifactId) => onChange({ ...draft, artifactId })}
					/>
					<Field label="Version" description="Defaults to the current version.">
						<Input
							type="number"
							min={1}
							value={draft.version}
							onChange={(event) => onChange({ ...draft, version: event.target.value })}
						/>
					</Field>
					{draft.type === "artifact" ? (
						<Field
							label="Mount directory"
							description={`Under ${ARTIFACT_MOUNT_ROOT}. Leave empty to use the Artifact name.`}
							error={mountError}
						>
							<Input
								className="font-mono"
								aria-invalid={mountError !== undefined}
								value={draft.mountPath}
								onChange={(event) => onChange({ ...draft, mountPath: event.target.value })}
							/>
						</Field>
					) : null}
				</>
			)
	}
}

interface LazyChoices<T> {
	readonly data: { readonly pages: ReadonlyArray<{ readonly data: ReadonlyArray<T> }> } | undefined
	readonly isFetchingNextPage: boolean
	readonly error: unknown
	readonly hasNextPage: boolean
	readonly fetchNextPage: () => Promise<{ readonly isError: boolean }>
}

function LazyPicker<T extends { readonly id: string }>({
	query,
	label,
	noun,
	placeholder,
	empty,
	chosen,
	check,
	onChange,
	describe,
	includeId = false,
}: {
	readonly query: LazyChoices<T>
	readonly label: string
	readonly noun: string
	readonly placeholder: string
	readonly empty: React.ReactNode
	readonly chosen: string
	readonly check: MountCheck | undefined
	readonly onChange: (id: string) => void
	readonly describe: (option: T) => string
	readonly includeId?: boolean
}): React.JSX.Element {
	const { data, error, isFetchingNextPage, hasNextPage, fetchNextPage } = query
	const options = choicesOf({
		data: data ?? { pages: [] },
		error,
		isFetchingNextPage,
		hasNextPage,
		fetchNextPage,
	})
	if (chosen === "" && options.items.length === 0 && options.more === null) {
		if (options.error !== undefined) {
			return <Callout tone="error">{options.error}</Callout>
		}
		return data === undefined ? (
			<p className="text-control text-muted-foreground">Loading {noun}…</p>
		) : (
			<Callout>{empty}</Callout>
		)
	}
	const items = options.items.map((item) => ({
		id: item.id,
		label: item.id === chosen && check?.state === "active" ? check.found : describe(item),
	}))
	if (chosen !== "" && !items.some((item) => item.id === chosen)) {
		items.unshift({ id: chosen, label: check?.state === "active" ? check.found : chosen })
	}
	return (
		<div className="space-y-2">
			<OptionPicker
				label={label}
				noun={noun}
				placeholder={placeholder}
				options={{ ...options, items }}
				value={{ id: chosen, gone: check?.state === "gone" }}
				onChange={onChange}
				describe={(item) =>
					includeId && item.label !== item.id ? `${item.label} · ${item.id}` : item.label
				}
			/>
			{check?.state === "pending" ? (
				<p className="text-control text-muted-foreground">
					Checking selected {label.toLowerCase()}…
				</p>
			) : null}
			{check?.state === "failed" ? (
				<Callout tone="error">
					Could not check the selected {label.toLowerCase()}.{" "}
					<Button variant="ghost" size="sm" onClick={check.retry}>
						Retry
					</Button>
				</Callout>
			) : null}
		</div>
	)
}

function MemoryStorePicker({
	chosen,
	check,
	onChange,
}: {
	readonly chosen: string
	readonly check: MountCheck | undefined
	readonly onChange: (id: string) => void
}): React.JSX.Element {
	return (
		<LazyPicker
			query={useInfiniteQuery(memoryStoreChoices)}
			label="Store"
			noun="memory stores"
			placeholder="Choose a store"
			empty={
				<>
					There are no memory stores yet.{" "}
					<Link to="/memory-stores/new" className="underline">
						Create one
					</Link>
					.
				</>
			}
			chosen={chosen}
			check={check}
			onChange={onChange}
			describe={(memoryStore) => memoryStore.name}
		/>
	)
}

function ArtifactPicker({
	skill,
	chosen,
	check,
	onChange,
}: {
	readonly skill: boolean
	readonly chosen: string
	readonly check: MountCheck | undefined
	readonly onChange: (id: string) => void
}): React.JSX.Element {
	return (
		<LazyPicker
			query={useInfiniteQuery(artifactChoices)}
			label={skill ? "Skill" : "Artifact"}
			noun="artifacts"
			placeholder={skill ? "Choose an artifact with a SKILL.md at its root" : "Choose an artifact"}
			empty="There are no artifacts yet. Create one with the CLI or the API."
			chosen={chosen}
			check={check}
			onChange={onChange}
			describe={(artifact) => `${artifact.name} (v${artifact.version})`}
			includeId={!skill}
		/>
	)
}
