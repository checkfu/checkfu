import type { PendingCreate, ProjectLockfile } from "@checkfu/authoring/lockfile"
import * as Effect from "effect/Effect"
import type { CheckfuClient } from "../Client.ts"
import {
	configurationChanges,
	configurationFields,
	desiredBody,
	fingerprint,
	matchesConfiguration,
	readRemote,
	remoteBody,
} from "./Resources.ts"
import type { Resource } from "./Resources.ts"
import type { Definition, ProjectResource, loadProject } from "./Source.ts"

export interface PlanRow {
	readonly file: string
	readonly action: "create" | "update" | "unchanged" | "archive" | "forget" | "skipped" | "blocked"
	readonly id?: string
	readonly fields?: ReadonlyArray<string>
	readonly reason?: string
}

interface PlannedResource {
	readonly row: PlanRow
	readonly source: ProjectResource
	readonly current: Resource | null
	readonly desired: Definition
	readonly pending: PendingCreate | undefined
}

export const hashOf = (remote: Resource): string => fingerprint(remoteBody(remote))

export const pendingDefinition = (source: ProjectResource, pending: PendingCreate) => {
	if (source.definition.kind !== pending.kind) {
		return undefined
	}
	const definition = desiredBody(source.definition)
	return fingerprint(definition) === pending.hash ? definition : undefined
}

export const planProject = (
	api: CheckfuClient["api"],
	project: Effect.Success<ReturnType<typeof loadProject>>,
	state: ProjectLockfile,
	options: { readonly force: boolean; readonly prune: boolean },
) =>
	Effect.gen(function* () {
		const resources: Array<PlannedResource> = []
		for (const source of project.resources) {
			const { key: file, definition } = source
			const entry = state.resources[file]
			const pending = state.pending_creates?.[file]
			const current = entry === undefined ? null : yield* readRemote(api, entry.kind, entry.id)
			const replacing = current === null || current.archived_at !== null
			const activeOverlap =
				pending !== undefined && current !== null && current.archived_at === null
			const replay =
				pending === undefined || activeOverlap ? undefined : pendingDefinition(source, pending)
			const desired = desiredBody(definition, replacing || pending !== undefined ? null : current)
			let row: PlanRow
			if (entry !== undefined && entry.kind !== definition.kind) {
				row = {
					file,
					action: "blocked",
					id: entry.id,
					reason: `File changed type from ${entry.kind} to ${definition.kind}.`,
				}
			} else if (activeOverlap) {
				row = {
					file,
					action: "blocked",
					id: current.id,
					reason: `The active resource ${current.id} shares this path with a pending create. Inspect the lock file history and resolve the two entries before applying.`,
				}
			} else if (pending !== undefined && replay === undefined) {
				row = {
					file,
					action: "blocked",
					reason:
						"A create is awaiting confirmation. Restore the original definition and its references, then apply it once.",
				}
			} else if (pending !== undefined || entry === undefined) {
				row = { file, action: "create" }
			} else if (replacing) {
				row = options.force
					? { file, action: "create", reason: `Replace ${entry.id}.` }
					: {
							file,
							action: "blocked",
							id: entry.id,
							reason: "Resource was archived or deleted. Use --force to replace it.",
						}
			} else if (matchesConfiguration(current, desired)) {
				row = { file, action: "unchanged", id: current.id }
			} else if (hashOf(current) !== entry.hash && !options.force) {
				row = {
					file,
					action: "blocked",
					id: current.id,
					reason:
						"Remote configuration changed. Update the file to match the remote configuration, or use --force to overwrite it.",
					fields: Object.keys(configurationChanges(current, desired.body)),
				}
			} else {
				row = {
					file,
					action: "update",
					id: current.id,
					fields: Object.keys(configurationChanges(current, desired.body)),
				}
			}
			resources.push({
				row,
				source,
				current: replacing ? null : current,
				desired,
				pending,
			})
		}

		const removed: Array<{ readonly row: PlanRow; readonly remote: Resource | null }> = []
		for (const file of project.missing) {
			const entry = state.resources[file]
			if (state.pending_creates?.[file] !== undefined) {
				removed.push({
					row: {
						file,
						action: "blocked",
						reason: "A create is awaiting confirmation. Restore its file and apply it once.",
					},
					remote: null,
				})
			} else if (entry !== undefined && !options.prune) {
				removed.push({
					row: {
						file,
						action: "skipped",
						id: entry.id,
						reason:
							entry.kind === "memory_store" || entry.kind === "vault"
								? "Source file is missing. Archive the resource explicitly if it is no longer needed."
								: "Source file is missing. Use --prune to archive it.",
					},
					remote: null,
				})
			} else if (entry !== undefined) {
				const remote = yield* readRemote(api, entry.kind, entry.id)
				if (remote === null || remote.archived_at !== null) {
					removed.push({ row: { file, action: "forget", id: entry.id }, remote: null })
				} else if (remote.type === "memory_store" || remote.type === "vault") {
					removed.push({
						row: {
							file,
							action: "blocked",
							id: entry.id,
							reason: "Archive the resource explicitly if it is no longer needed.",
						},
						remote,
					})
				} else if (hashOf(remote) !== entry.hash && !options.force) {
					removed.push({
						row: {
							file,
							action: "blocked",
							id: entry.id,
							reason: "Remote configuration changed. Use --force with --prune to archive it.",
						},
						remote,
					})
				} else {
					removed.push({ row: { file, action: "archive", id: entry.id }, remote })
				}
			}
		}

		return {
			resources,
			removed,
			rows: [...resources.map(({ row }) => row), ...removed.map(({ row }) => row)],
		}
	})

export type ProjectPlan = Effect.Success<ReturnType<typeof planProject>>

export const detailedPlan = (plan: ProjectPlan) => [
	...plan.resources.map(({ row, source, current, desired }) => {
		if (row.action === "create") {
			return { ...row, configuration: source.document }
		}
		if (row.fields !== undefined && current !== null) {
			const before = new Map<string, unknown>(
				Object.entries(configurationFields(current.type, remoteBody(current).body)),
			)
			const after = new Map<string, unknown>(
				Object.entries(configurationFields(desired.kind, desired.body)),
			)
			return {
				...row,
				changes: Object.fromEntries(
					row.fields.map((field) => [
						field,
						{
							from: before.get(field),
							to: after.get(field),
						},
					]),
				),
			}
		}
		return row
	}),
	...plan.removed.map(({ row }) => row),
]
