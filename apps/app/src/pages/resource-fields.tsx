import * as stylex from "@stylexjs/stylex"
import { ui } from "@checkfu/ui/layout-styles"
import { font, space } from "@checkfu/ui/tokens.stylex"
import { ARTIFACT_MOUNT_ROOT } from "@checkfu/sdk/PathSegment"
import { Button } from "@checkfu/ui/button"
import { Callout } from "@checkfu/ui/callout"
import { Field } from "@checkfu/ui/field"
import { Input, Select } from "@checkfu/ui/input"
import { useInfiniteQuery } from "@tanstack/react-query"
import { Link } from "@tanstack/react-router"
import { lazy, Suspense } from "react"
import type * as React from "react"
import { choicesOf, OptionPicker } from "../option-picker.tsx"
import { artifactChoices, memoryStoreChoices } from "../queries.ts"
import { checkoutError } from "../session-resources.ts"
import type { ResourceDraft } from "../session-resources.ts"
import type { MountCheck } from "./resource-checks.ts"

const styles = stylex.create({
	row: {
		display: "flex",
		alignItems: "center",
		gap: space.md,
		fontSize: font.control,
	},
	stack: {
		display: "flex",
		flexDirection: "column",
		rowGap: space.md,
	},
})

const SavedFileFields = lazy(() => import("./saved-file-fields.tsx"))

export default function ResourceFields({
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
					<SavedFileFields draft={draft} check={check} error={mountError} onChange={onChange} />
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
						<p {...stylex.props(ui.hint)}>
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
					<label {...stylex.props(styles.row)}>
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
							xstyle={ui.code}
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
								xstyle={ui.code}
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
			<p {...stylex.props(ui.controlHint)}>Loading {noun}…</p>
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
		<div {...stylex.props(styles.stack)}>
			<OptionPicker
				label={label}
				noun={noun}
				placeholder={placeholder}
				options={{ ...options, items }}
				value={{ id: chosen, gone: check?.state === "gone" }}
				onChange={onChange}
				showIdsForMatchingLabels
				describe={(item) =>
					includeId && item.label !== item.id ? `${item.label} · ${item.id}` : item.label
				}
			/>
			{check?.state === "pending" ? (
				<p {...stylex.props(ui.controlHint)}>Checking selected {label.toLowerCase()}…</p>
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
					<Link to="/memory-stores/new" {...stylex.props(ui.underlined)}>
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
