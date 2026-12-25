import { AutomationResourceNode, SessionStatus } from "@checkfu/sdk/Schemas"
import type { AutomationResourceAction } from "@checkfu/sdk/Schemas"
import { Field, Input, Select, Textarea } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { Schema } from "effect"
import { Component } from "effect/ui"
import type { Html } from "effect/ui/html"
import { workflowArtifactFileFields } from "./WorkflowArtifactFilesEditor.ts"
import { workflowSampleArgument } from "./WorkflowSampleArgument.ts"
import type { WorkflowSampleField } from "./WorkflowSampleArgument.ts"
import type { WorkspaceFinderKind } from "./WorkspaceNameFinder.ts"
import { loadingPart } from "../effect-ui/loadingPart.ts"

const FindWorkspace = Component.lazy("WorkspaceNameFinder", () =>
	import("./WorkspaceNameFinder.ts").then(({ WorkspaceNameFinder }) => WorkspaceNameFinder),
)

export const ResourceStepKind = Schema.Literals([
	"memory_read",
	"memory_write",
	"memory_delete",
	"file_read",
	"file_write",
	"artifact_read",
	"artifact_save",
	"sessions",
	"message",
])
export type ResourceStepKind = typeof ResourceStepKind.Type
type ResourceNode = typeof AutomationResourceNode.Encoded
export const isResourceStepKind = Schema.is(ResourceStepKind)
export const isResourceNode = Schema.is(AutomationResourceNode)

export const resourceStepLabels: Record<ResourceStepKind, string> = {
	memory_read: "Read Memory",
	memory_write: "Write Memory",
	memory_delete: "Delete Memory",
	file_read: "Read File",
	file_write: "Write File",
	artifact_read: "Read Artifact or Skill",
	artifact_save: "Save Artifact or Skill version",
	sessions: "Read Sessions",
	message: "Message a Session",
}
const resourceExitLabels = {
	out: "On success",
	missing: "When the path is missing",
	conflict: "When the resource changed",
	none: "When there are no new Sessions",
	error: "On resource error",
}

export const resourceExitLabel = (exit: string) =>
	Object.entries(resourceExitLabels).find(([name]) => name === exit)?.[1] ?? exit

export const ResourceDraft = Schema.Struct({
	kind: ResourceStepKind,
	fields: Schema.Record(Schema.String, Schema.String),
})
type ResourceDraft = typeof ResourceDraft.Type

interface ResourceField {
	readonly key: string
	readonly label: string
	readonly description?: string
	readonly multiline?: boolean
	readonly optional?: boolean
	readonly choices?: ReadonlyArray<string>
	readonly resource?: typeof WorkspaceFinderKind.Type
	readonly template?: true | "number"
}

const memoryStore = {
	key: "memory_store_id",
	label: "Memory store ID",
	resource: "memory",
	template: true,
} as const
const artifact = {
	key: "artifact_id",
	label: "Artifact ID",
	resource: "artifact",
	template: true,
} as const
const path = { key: "path", label: "Path", template: true } as const
const content = { key: "content", label: "Text content", multiline: true, template: true } as const
const hashHelp = "Use a SHA-256 hash or reference the hash from a Memory read."
const fieldsFor: Record<ResourceStepKind, ReadonlyArray<ResourceField>> = {
	memory_read: [memoryStore, path],
	memory_write: [
		memoryStore,
		path,
		content,
		{
			key: "content_sha256",
			label: "Expected content SHA-256 (optional)",
			description: `${hashHelp} Leave blank to create the path only when it is missing.`,
			optional: true,
			template: true,
		},
	],
	memory_delete: [
		memoryStore,
		path,
		{
			key: "expected_content_sha256",
			label: "Expected content SHA-256",
			description: hashHelp,
			template: true,
		},
	],
	file_read: [{ key: "file_id", label: "File ID", resource: "file", template: true }],
	file_write: [
		{ key: "name", label: "File name", template: true },
		{ key: "mime_type", label: "Text MIME type", template: true },
		content,
	],
	artifact_read: [artifact, path, { key: "version", label: "Version (optional)", optional: true }],
	artifact_save: [
		artifact,
		{
			key: "expected_version",
			label: "Expected current version",
			description: "Enter a number or reference the version from an Artifact read.",
			template: "number",
		},
		{
			key: "files",
			label: "Files",
			description: 'Enter a JSON array of files with "path" and "content" fields.',
			multiline: true,
		},
	],
	sessions: [
		{ key: "agent_id", label: "Agent ID", resource: "agent", template: true },
		{ key: "limit", label: "Session limit", description: "Choose from 1 to 50 Sessions." },
		{ key: "status", label: "Session status", choices: SessionStatus.literals, optional: true },
	],
	message: [
		{
			key: "session_id",
			label: "Session ID",
			resource: "session",
			template: true,
		},
		{ key: "text", label: "Message", multiline: true, template: true },
	],
}

const defaults: Partial<Record<ResourceStepKind, Record<string, string>>> = {
	file_write: { mime_type: "text/plain" },
	sessions: { limit: "10" },
}
export const emptyResourceDraft = (kind: ResourceStepKind): ResourceDraft => ({
	kind,
	fields: defaults[kind] ?? {},
})

export const resourceStepKindOf = (
	node: ResourceNode | AutomationResourceAction,
): ResourceStepKind => {
	switch (node.type) {
		case "memory":
			return `memory_${node.action}`
		case "file":
			return `file_${node.action}`
		case "artifact":
			return `artifact_${node.action}`
		default:
			return node.type
	}
}

export function resourceDraftOf(node: ResourceNode | AutomationResourceAction): ResourceDraft {
	const kind = resourceStepKindOf(node)
	const fields = Object.fromEntries(
		Object.entries(node).flatMap(([key, value]) => {
			if (typeof value === "string" || typeof value === "number") {
				return [[key, String(value)]]
			}
			if (key === "files") {
				return [[key, JSON.stringify(value, null, 2)]]
			}
			return []
		}),
	)
	if (
		node.type === "memory" &&
		node.action === "write" &&
		node.precondition.type === "content_sha256"
	) {
		fields.content_sha256 = node.precondition.content_sha256
	}
	return { kind, fields }
}

const parseFiles = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))
const decodeNode = Schema.decodeUnknownOption(AutomationResourceNode)
const integer = (value: string | undefined) =>
	value !== undefined && /^\d+$/u.test(value) ? Number(value) : undefined

export function resourceNodeOf({ kind, fields }: ResourceDraft): ResourceNode | undefined {
	const success = { out: null, error: null }
	const missing = { ...success, missing: null }
	const conflict = { ...success, conflict: null }
	const { content, path, memory_store_id, artifact_id } = fields
	const memory = { type: "memory", memory_store_id, path }
	const artifact = { type: "artifact", artifact_id }
	const node = (() => {
		switch (kind) {
			case "memory_read":
				return { ...memory, action: "read", then: missing }
			case "memory_write":
				return {
					...memory,
					action: "write",
					content: content ?? "",
					precondition: fields.content_sha256
						? { type: "content_sha256", content_sha256: fields.content_sha256 }
						: { type: "absent" },
					then: conflict,
				}
			case "memory_delete":
				return {
					...memory,
					action: "delete",
					expected_content_sha256: fields.expected_content_sha256,
					then: conflict,
				}
			case "file_read":
				return { type: "file", action: "read", file_id: fields.file_id, then: success }
			case "file_write":
				return {
					type: "file",
					action: "write",
					name: fields.name,
					mime_type: fields.mime_type,
					content: content ?? "",
					then: success,
				}
			case "artifact_read":
				return {
					...artifact,
					action: "read",
					path,
					...(fields.version ? { version: integer(fields.version) } : {}),
					then: missing,
				}
			case "artifact_save": {
				const files = parseFiles(fields.files ?? "")
				return {
					...artifact,
					action: "save",
					expected_version:
						integer(fields.expected_version) ?? (fields.expected_version || undefined),
					files: files._tag === "Some" ? files.value : undefined,
					then: conflict,
				}
			}
			case "sessions":
				return {
					type: kind,
					agent_id: fields.agent_id,
					limit: integer(fields.limit),
					...(fields.status ? { status: fields.status } : {}),
					then: { ...success, none: null },
				}
			case "message":
				return { type: kind, session_id: fields.session_id, text: fields.text, then: success }
		}
	})()
	const decoded = decodeNode(node)
	return decoded._tag === "Some" ? decoded.value : undefined
}

export function workflowResourceFields<M>(
	h: Html.H<M>,
	id: string,
	draft: ResourceDraft,
	busy: boolean,
	edit: (draft: ResourceDraft) => M,
	samples: ReadonlyArray<WorkflowSampleField>,
) {
	const textSamples = samples.filter(({ value }) => typeof value === "string")
	const numberSamples = samples.filter(({ value }) => typeof value === "number")
	return fieldsFor[draft.kind].flatMap(
		({ key, label, description, multiline, choices, optional, resource, template }) => {
			const fieldId = `${id}-${key}`
			const hint =
				resource === undefined
					? description
					: "Choose a saved resource, enter an ID, or use a reference from the trigger or an earlier step."
			const value = draft.fields[key] ?? ""
			const change = ({ value }: { readonly value: string }) =>
				edit({ ...draft, fields: { ...draft.fields, [key]: value } })
			const input = Field(
				h,
				{ id: fieldId, label, ...(hint === undefined ? {} : { description: hint }) },
				(attrs) => [
					choices !== undefined
						? Select(h)
								.attrs(attrs)
								.value(value)
								.disabled(busy)
								.on("change", change)
								.children(
									h.option.attr("value", "").children(optional ? "Any status" : "Choose a value"),
									choices.map((choice) =>
										h.option.key(choice).attr("value", choice).children(choice),
									),
								)
						: multiline === true
							? Textarea(h, { style: key === "files" ? ui.code : ui.body })
									.attrs({ ...attrs, rows: "4" })
									.value(value)
									.disabled(busy)
									.on("input", change)
							: Input(h).attrs(attrs).value(value).disabled(busy).on("input", change),
					resource === undefined
						? null
						: FindWorkspace(h, {
								key: fieldId,
								props: {
									kind: resource,
									selected: value,
									fieldId,
									browse: true,
									disabled: busy,
									...(draft.kind === "memory_read" ? { readArchivedMemory: true } : {}),
								},
								onEmit: { Selected: ({ id }) => change({ value: id }) },
								fallback: (result) => loadingPart(h, result, "resource picker"),
							}),
				],
			)
			if (key === "files") {
				return [
					input,
					workflowArtifactFileFields(h, fieldId, value, textSamples, busy, (value) =>
						change({ value }),
					),
				]
			}
			const mapped = template === "number" ? numberSamples : textSamples
			if (template === undefined || mapped.length === 0) {
				return [input]
			}
			return [
				input,
				workflowSampleArgument(h, {
					id: `${fieldId}-sample`,
					label: `Map ${label}`,
					current: value,
					samples: mapped,
					busy,
					edit: (reference) => change({ value: reference ?? "" }),
				}),
			]
		},
	)
}
