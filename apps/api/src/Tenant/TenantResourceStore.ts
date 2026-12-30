import { MAX_LIVE_AUTOMATIONS, MAX_SESSION_AUTOMATIONS } from "@checkfu/domain/AutomationLimits"
import { DELETED } from "@checkfu/domain/Listing"
import * as Schema from "effect/Schema"
import { saveAlarmJob } from "../Sqlite/AlarmJobs.ts"
import type { ExperimentChange } from "./TenantExperiments.ts"
import { moveFollowingProfiles } from "./TenantAgentProfiles.ts"
import { admitPublication } from "./TenantExperiments.ts"
import {
	containsText,
	rowNullableNumber,
	rowNullableString,
	rowNumber,
	rowString,
	sqlAll,
	sqlOne,
} from "../Sqlite/SqlStorage.ts"
import type { DoSql, SqlRow } from "../Sqlite/SqlStorage.ts"
import { addAfterRow, nextRowCursor, readPage, rowCursor } from "./TenantPages.ts"

// ─── Shared Pagination & Helpers ─────────────────────────────────────────────

/** Selects the storage owner for a durable byte purge. */
export type ByteKind = "file" | "artifact"

const purgeJobId = (kind: ByteKind, id: string) => `byte_purge:${kind}:${id}`

/** Alarm job that deletes a file at the end of its lifetime; its id is the kind, a colon and the file's. */
export const FILE_EXPIRY_JOB_KIND = "file_expiry"
/** Tries over about a day, after which `file.deleted` is given up. A file that is still there gets a new job daily. */
const FILE_EXPIRY_ATTEMPTS = 33

/**
 * In `origin_session_id`, says that a file holds an image sent inside a message of this session and
 * that nothing else has named it. The file goes with its session. Reads leave the mark out.
 */
const IMAGE_OF_SESSION = "image_of:"
const SESSION_IMAGE_BATCH = 200

const normalizeSearch = (raw: string): string =>
	raw.trim().toWellFormed().replaceAll("\0", "\uFFFD").normalize().toLowerCase()

/** Limits a list to the asked dates and to the rows after its cursor. */
const addPageConditions = (
	conditions: Array<string>,
	params: Array<string | number | null>,
	options: {
		readonly created_from?: number
		readonly created_through?: number
		readonly cursor?: string
	},
	order: "asc" | "desc",
) => {
	if (options.created_from !== undefined) {
		conditions.push("created_at >= ?")
		params.push(options.created_from)
	}
	if (options.created_through !== undefined) {
		conditions.push("created_at <= ?")
		params.push(options.created_through)
	}
	addAfterRow(conditions, params, order, options.cursor)
}

const holdsOrIsHeldBy = (a: string, b: string): boolean =>
	a.startsWith(`${b}/`) || b.startsWith(`${a}/`)

// ─── File Types ──────────────────────────────────────────────────────────────

/** Lifecycle status of a tenant file record (`""` while reserved before upload finalization). */
type TenantFileStatus = "" | "ready" | "deleted"

/** Persisted tenant file metadata and upload reservation row. */
export interface TenantFileRecord {
	readonly pending_creation_origin?: string
	readonly id: string
	readonly workspace_id: string
	readonly status: TenantFileStatus
	readonly filename: string
	readonly content_type: string
	readonly size: number
	readonly sha256: string
	readonly origin_session_id: string
	readonly origin_turn: number
	readonly origin_path: string
	readonly reservations: number
	readonly open_reservation: number
	readonly created_at: number
	readonly updated_at: number
	readonly expires_in_seconds: number
	readonly expires_at: number | null
	readonly internal: boolean
}

/** Outcome of reserving a file identifier prior to writing bytes to object storage. */
export type TenantFileReserveResult =
	| { readonly status: "erasing" }
	| { readonly status: "reserved"; readonly reservation: number }
	| { readonly status: "already_exists"; readonly file: TenantFileRecord }

/** Outcome of finalizing a reserved tenant file record. */
export type TenantFileCreateResult =
	| { readonly status: "created"; readonly file: TenantFileRecord }
	| { readonly status: "already_exists"; readonly file: TenantFileRecord }
	| { readonly status: "reservation_lapsed" }
	| { readonly status: "origin_incomplete" }
	| { readonly status: "session_deleted" }

/** Cursor-paginated page of tenant file records. */
export interface TenantFilePage {
	readonly data: ReadonlyArray<TenantFileRecord>
	readonly next_cursor: string | null
}

// ─── Environment Types ───────────────────────────────────────────────────────

/** Lifecycle status of a tenant execution environment. */
type TenantEnvironmentStatus = "active" | "archived" | "deleted"

/** Persisted environment definition, runner key digest, and versioning metadata. */
export interface TenantEnvironmentRecord {
	readonly id: string
	readonly workspace_id: string
	readonly status: TenantEnvironmentStatus
	readonly version: number
	readonly name: string
	readonly description: string | null
	readonly config_json: string
	readonly metadata_json: string
	readonly runner_key_digest: string
	readonly runner_key_created_at: number | null
	readonly created_at: number
	readonly updated_at: number
	readonly archived_at: number | null
}

/** Outcome of creating a tenant environment with idempotency support. */
export type TenantEnvironmentCreateResult =
	| { readonly status: "created"; readonly environment: TenantEnvironmentRecord }
	| { readonly status: "reused"; readonly environment: TenantEnvironmentRecord }
	| { readonly status: "conflict" }
	| { readonly status: "erasing" }
	| { readonly status: "already_exists" }

/** Outcome of updating, archiving, or rotating credentials on a tenant environment. */
export type TenantEnvironmentMutationResult =
	| { readonly status: "ok"; readonly environment: TenantEnvironmentRecord }
	| { readonly status: "not_found" }
	| { readonly status: "archived" }
	| { readonly status: "version_conflict" }
	| { readonly status: "in_use"; readonly automation_id: string }
	| { readonly status: "type_change" }
	| { readonly status: "runner_key_needs_self_hosted" }

/** The deleted environment, null when there is none, or the live automation that still uses it. */
export type TenantEnvironmentDeletion =
	| TenantEnvironmentRecord
	| Extract<TenantEnvironmentMutationResult, { readonly status: "in_use" }>
	| null

/** Cursor-paginated page of tenant environment records. */
export interface TenantEnvironmentPage {
	readonly data: ReadonlyArray<TenantEnvironmentRecord>
	readonly next_cursor: string | null
}

// ─── Agent Types ─────────────────────────────────────────────────────────────

/** Lifecycle status of a tenant agent definition. */
type TenantAgentStatus = "active" | "archived"

/** Persisted current-head definition of a tenant agent. */
export interface TenantAgentRecord {
	readonly experiment?: { readonly id: string; readonly share: number; readonly baseline: number }
	readonly id: string
	readonly workspace_id: string
	readonly status: TenantAgentStatus
	readonly version: number
	readonly current_version_id: string
	readonly name: string
	readonly harness: string
	readonly replies_only: boolean
	readonly model_id: string
	readonly provider_credential_id: string
	readonly model_effort: string
	readonly model_fallbacks: string
	readonly has_system: boolean
	readonly system: string
	readonly has_description: boolean
	readonly description: string
	readonly mcp_servers: string
	readonly tools: string
	readonly skills: string
	readonly skill_history: string
	readonly subagents: string
	readonly requires_action_timeout_seconds: number
	readonly git_identity: string
	readonly default_model_spend_limit_micro_usd: number | null
	readonly memory_stores: string
	readonly turn_timeout_seconds: number | null
	readonly stream_idle_timeout_seconds: number | null
	readonly max_identical_tool_calls: number | null
	readonly max_tool_calls_per_turn: number | null
	/** JSON array of the tool names whose last successful call marks a run as handed to a person. */
	readonly handoff_tools: string
	/** The saved, unpublished change to the agent as the API's draft JSON, or "" when there is none. */
	readonly draft_json: string
	readonly metadata_json: string
	readonly created_at: number
	readonly updated_at: number
	readonly archived_at: number | null
}

/** Immutable snapshot row representing a single published version of an agent. */
export interface TenantAgentVersionRecord {
	readonly agent_id: string
	readonly version: number
	readonly version_id: string
	readonly workspace_id: string
	readonly name: string
	readonly harness: string
	readonly replies_only: boolean
	readonly model_id: string
	readonly provider_credential_id: string
	readonly model_effort: string
	readonly model_fallbacks: string
	readonly has_system: boolean
	readonly system: string
	readonly has_description: boolean
	readonly description: string
	readonly mcp_servers: string
	readonly tools: string
	readonly skills: string
	readonly subagents: string
	readonly requires_action_timeout_seconds: number
	readonly git_identity: string
	readonly default_model_spend_limit_micro_usd: number | null
	readonly memory_stores: string
	readonly turn_timeout_seconds: number | null
	readonly stream_idle_timeout_seconds: number | null
	readonly max_identical_tool_calls: number | null
	readonly max_tool_calls_per_turn: number | null
	/** JSON array of the tool names whose last successful call marks a run as handed to a person. */
	readonly handoff_tools: string
	readonly metadata_json: string
	readonly created_at: number
}

/** Outcome of creating a tenant agent with idempotency support. */
export type TenantAgentCreateResult =
	| { readonly status: "name_taken" }
	| { readonly status: "created"; readonly agent: TenantAgentRecord }
	| { readonly status: "reused"; readonly agent: TenantAgentRecord }
	| { readonly status: "conflict" }
	| { readonly status: "erasing" }
	| { readonly status: "already_exists" }

/** Outcome of updating or archiving a tenant agent. */
export type TenantAgentMutationResult =
	| { readonly status: "ok"; readonly agent: TenantAgentRecord }
	| { readonly status: "not_found" }
	| { readonly status: "archived" }
	| { readonly status: "version_conflict" }
	| { readonly status: "in_use"; readonly automation_id: string }

/** Result of reserving automation capacity and validating its resource references. */
export type TenantAutomationResourceClaimResult =
	| {
			readonly status: "at_capacity"
			readonly scope: "workspace" | "session"
			readonly limit: number
	  }
	| { readonly status: "stale" }
	| { readonly status: "ok" }
	| { readonly status: "agent_not_found"; readonly id: string }
	| { readonly status: "agent_archived"; readonly id: string }
	| { readonly status: "environment_not_found"; readonly id: string }
	| { readonly status: "environment_archived"; readonly id: string }
	| { readonly status: "memory_store_not_found"; readonly id: string }
	| { readonly status: "memory_store_archived"; readonly id: string }
	| { readonly status: "artifact_not_found"; readonly id: string }

/** Names one version of an Agent in the claims of an Automation. */
export const agentVersionRef = (agentId: string, version: number): string => `${agentId}@${version}`

/** An Agent version that has an artifact as a skill, and what still starts sessions of it. */
export interface TenantSkillUser {
	readonly agent_id: string
	readonly name: string
	readonly version: number
	readonly current: boolean
	readonly experiment: boolean
	readonly profiles: ReadonlyArray<string>
}

/** Result of deleting an artifact that nothing uses, or what uses it. */
export type TenantArtifactDeletion =
	| TenantArtifactRecord
	| { readonly status: "in_use"; readonly automation_id: string }
	| { readonly status: "has_skill_users"; readonly users: ReadonlyArray<TenantSkillUser> }
	| null

/** A version conflict leaves all bytes and references intact and reports the latest version. */
export type TenantConditionalArtifactDeletion =
	| TenantArtifactDeletion
	| { readonly status: "version_conflict"; readonly version: number }

/** A memory store that an Automation names, as its claim records it. */
export interface AutomationMemoryStoreRef {
	readonly id: string
	/** The Automation only reads it, which an archived store still allows. */
	readonly read_only: boolean
	/** The saved Automation names it already, so its state is not checked again. */
	readonly saved: boolean
}

/** Cursor-paginated page of tenant agent records. */
export interface TenantAgentPage {
	readonly data: ReadonlyArray<TenantAgentRecord>
	readonly next_cursor: string | null
}

/** Cursor-paginated page of immutable tenant agent version records. */
export interface TenantAgentVersionPage {
	readonly data: ReadonlyArray<TenantAgentVersionRecord>
	readonly next_cursor: string | null
}

// ─── Artifact Types ──────────────────────────────────────────────────────────

/** Lifecycle status of a tenant artifact record (`""` while reserved before first commit). */
type TenantArtifactStatus = "" | "active" | "deleted"
/** Access level granted to unauthenticated visitors of a published artifact. */
type TenantArtifactPublicAccess = "" | "view" | "read" | "write"

/** Persisted metadata, publication settings, and reservation state for a tenant artifact. */
export interface TenantArtifactRecord {
	readonly pending_creation?: boolean
	readonly pending_version_at?: number
	readonly id: string
	readonly workspace_id: string
	readonly status: TenantArtifactStatus
	readonly version: number
	readonly name: string
	readonly manifest: string
	readonly capabilities: string
	readonly made_from: string
	readonly creation_request: string
	readonly version_request: string
	readonly file_count: number
	readonly total_bytes: number
	readonly reservations: number
	readonly open_reservation: number
	readonly publication_token: string
	readonly pinned_version: number
	readonly published_at: number
	readonly public_access: TenantArtifactPublicAccess
	readonly public_grant: string
	readonly publication_visibility: "public" | "workspace"
	readonly created_at: number
	readonly updated_at: number
}

/** Immutable manifest snapshot row for a single published version of an artifact. */
export interface TenantArtifactVersionRecord {
	readonly artifact_id: string
	readonly version: number
	readonly workspace_id: string
	readonly manifest: string
	readonly capabilities: string
	readonly made_from: string
	readonly file_count: number
	readonly total_bytes: number
	readonly created_at: number
}

/** Outcome of reserving an artifact identifier prior to uploading bundle objects. */
export type TenantArtifactReserveResult =
	| { readonly status: "erasing" }
	| { readonly status: "reserved"; readonly reservation: number }
	| { readonly status: "already_exists"; readonly artifact: TenantArtifactRecord }

/** Outcome of finalizing or versioning a tenant artifact. */
export type TenantArtifactMutationResult =
	| { readonly status: "ok"; readonly artifact: TenantArtifactRecord }
	| { readonly status: "already_exists"; readonly artifact: TenantArtifactRecord }
	| { readonly status: "not_found" }
	| { readonly status: "reservation_lapsed" }
	| { readonly status: "version_conflict" }

/** Cursor-paginated page of tenant artifact records. */
export interface TenantArtifactPage {
	readonly data: ReadonlyArray<TenantArtifactRecord>
	readonly next_cursor: string | null
}

/** Cursor-paginated page of tenant artifact version records. */
export interface TenantArtifactVersionPage {
	readonly data: ReadonlyArray<TenantArtifactVersionRecord>
	readonly next_cursor: string | null
}

// ─── Memory Store & Memory Types ─────────────────────────────────────────────

/** Lifecycle status of a tenant memory store. */
type TenantMemoryStoreStatus = "active" | "archived" | "deleted"

/** Persisted memory store metadata and repo-lineage pointer row. */
export interface TenantMemoryStoreRecord {
	readonly id: string
	readonly workspace_id: string
	readonly status: TenantMemoryStoreStatus
	readonly name: string
	readonly description: string
	readonly metadata_json: string
	readonly configuration_version: number
	readonly memory_count: number
	readonly layout_version: number
	readonly lineage_id: string
	readonly created_at: number
	readonly updated_at: number
	readonly archived_at: number | null
}

/** Persisted memory entry row stored under a tenant memory store path. */
export interface TenantMemoryRecord {
	readonly id: string
	readonly workspace_id: string
	readonly memory_store_id: string
	readonly path: string
	readonly status: "present" | "deleted"
	readonly content: string
	readonly content_sha256: string
	readonly content_size_bytes: number
	readonly version: number
	readonly commit_id: string | null
	readonly session_id: string | null
	readonly created_at: number
	readonly updated_at: number
}

/** Outcome of creating a tenant memory store with idempotency support. */
export type TenantMemoryStoreCreateResult =
	| { readonly status: "created"; readonly store: TenantMemoryStoreRecord }
	| { readonly status: "reused"; readonly store: TenantMemoryStoreRecord }
	| { readonly status: "conflict" }
	| { readonly status: "already_exists" }
	| { readonly status: "erasing" }

/** Outcome of updating, archiving, or deleting a tenant memory store. */
export type TenantMemoryStoreMutationResult =
	| { readonly status: "ok"; readonly store: TenantMemoryStoreRecord }
	| { readonly status: "not_found" }
	| { readonly status: "archived" }
	| { readonly status: "configuration_conflict" }

type TenantInUse = Extract<TenantAgentMutationResult, { readonly status: "in_use" }>
/** Result of archiving a memory store; `in_use` names the Automation that keeps it. */
export type TenantMemoryStoreArchival = TenantMemoryStoreMutationResult | TenantInUse

/** Optimistic concurrency precondition checked before writing or deleting a memory entry. */
export type TenantMemoryWritePrecondition =
	| { readonly type: "none" }
	| { readonly type: "if_not_exists" }
	| { readonly type: "content_sha256"; readonly content_sha256: string }

/** A memory entry to write, and the condition it is written on. */
export interface TenantMemoryWriteInput {
	readonly id: string
	readonly workspace_id: string
	readonly memory_store_id: string
	readonly path: string
	readonly content: string
	readonly content_sha256: string
	readonly content_size_bytes: number
	readonly precondition: TenantMemoryWritePrecondition
	/** The write puts a redaction marker in place of a memory's content, which an archived store takes too. */
	readonly redaction?: true
	readonly max_memories: number
	readonly commit_id?: string | null
	readonly session_id?: string | null
	readonly now_ms?: number
}

/** A Session with events a notes file has not folded in yet: past `after_seq`, as of `status_seq`. */
export interface TenantConsolidationSource {
	readonly session_id: string
	readonly status_seq: number
	readonly after_seq: number
}

/** How far a notes file has folded in a Session: its events through `event_seq`, all of it as of `status_seq`. */
export interface TenantConsolidationMark {
	readonly session_id: string
	readonly event_seq: number
	readonly status_seq: number
}

/** Outcome of writing a memory entry to a tenant memory store. */
export type TenantMemoryWriteResult =
	| { readonly status: "written"; readonly memory: TenantMemoryRecord; readonly created: boolean }
	| { readonly status: "store_not_found" }
	| { readonly status: "store_archived" }
	| { readonly status: "path_conflict"; readonly conflicts_with: string }
	| { readonly status: "precondition_failed" }
	| { readonly status: "limit_reached" }

/** Outcome of deleting a memory entry from a tenant memory store. */
export type TenantMemoryDeleteResult =
	| { readonly status: "deleted"; readonly memory: TenantMemoryRecord }
	| { readonly status: "store_not_found" }
	| { readonly status: "store_archived" }
	| { readonly status: "not_found" }
	| { readonly status: "precondition_failed" }

/** Cursor-paginated page of tenant memory store records. */
export interface TenantMemoryStorePage {
	readonly data: ReadonlyArray<TenantMemoryStoreRecord>
	readonly next_cursor: string | null
}

/** What a memory listing shows of one memory: no content. */
interface TenantMemoryIndexEntry {
	readonly id: string
	readonly path: string
	readonly content_sha256: string
	readonly content_size_bytes: number
	readonly created_at: number
	readonly updated_at: number
}

/** A page of a store's memories in path order, and whether more follow it. */
export interface TenantMemoryIndexPage {
	readonly data: ReadonlyArray<TenantMemoryIndexEntry>
	readonly has_more: boolean
}

/** A page of a store's memories with their content, and the path the next page starts after. */
// ─── Row Decoders ────────────────────────────────────────────────────────────

const decodeFileRow = (row: SqlRow): TenantFileRecord => {
	const pending = rowNullableString(row, "pending_creation_origin")
	const status = rowString(row, "status")
	return {
		id: rowString(row, "id"),
		workspace_id: rowString(row, "workspace_id"),
		...(pending === null ? {} : { pending_creation_origin: pending }),
		status: status === "ready" || status === "deleted" ? status : "",
		filename: rowString(row, "filename"),
		content_type: rowString(row, "content_type"),
		size: rowNumber(row, "size"),
		sha256: rowString(row, "sha256"),
		origin_session_id: rowString(row, "origin_session_id").startsWith(IMAGE_OF_SESSION)
			? ""
			: rowString(row, "origin_session_id"),
		origin_turn: rowNumber(row, "origin_turn"),
		origin_path: rowString(row, "origin_path"),
		reservations: rowNumber(row, "reservations"),
		open_reservation: rowNumber(row, "open_reservation"),
		created_at: rowNumber(row, "created_at"),
		updated_at: rowNumber(row, "updated_at"),
		expires_in_seconds: rowNumber(row, "expires_in_seconds"),
		expires_at: rowNullableNumber(row, "expires_at"),
		internal: rowNumber(row, "internal") !== 0,
	}
}

const decodeEnvironmentRow = (row: SqlRow): TenantEnvironmentRecord => {
	const status = rowString(row, "status")
	return {
		id: rowString(row, "id"),
		workspace_id: rowString(row, "workspace_id"),
		status: status === "archived" || status === "deleted" ? status : "active",
		version: rowNumber(row, "version"),
		name: rowString(row, "name"),
		description: rowNullableString(row, "description"),
		config_json: rowString(row, "config_json"),
		metadata_json: rowString(row, "metadata_json"),
		runner_key_digest: rowString(row, "runner_key_digest"),
		runner_key_created_at: rowNullableNumber(row, "runner_key_created_at"),
		created_at: rowNumber(row, "created_at"),
		updated_at: rowNumber(row, "updated_at"),
		archived_at: rowNullableNumber(row, "archived_at"),
	}
}

const decodeAgentFields = (row: SqlRow) => ({
	workspace_id: rowString(row, "workspace_id"),
	name: rowString(row, "name"),
	harness: rowString(row, "harness"),
	replies_only: rowNumber(row, "replies_only") !== 0,
	model_id: rowString(row, "model_id"),
	provider_credential_id: rowString(row, "provider_credential_id"),
	model_effort: rowString(row, "model_effort"),
	model_fallbacks: rowString(row, "model_fallbacks"),
	has_system: rowNumber(row, "has_system") !== 0,
	system: rowString(row, "system"),
	has_description: rowNumber(row, "has_description") !== 0,
	description: rowString(row, "description"),
	mcp_servers: rowString(row, "mcp_servers"),
	tools: rowString(row, "tools"),
	skills: rowString(row, "skills"),
	subagents: rowString(row, "subagents"),
	requires_action_timeout_seconds: rowNumber(row, "requires_action_timeout_seconds"),
	git_identity: rowString(row, "git_identity"),
	default_model_spend_limit_micro_usd: rowNullableNumber(
		row,
		"default_model_spend_limit_micro_usd",
	),
	memory_stores: rowString(row, "memory_stores"),
	turn_timeout_seconds: rowNullableNumber(row, "turn_timeout_seconds"),
	stream_idle_timeout_seconds: rowNullableNumber(row, "stream_idle_timeout_seconds"),
	max_identical_tool_calls: rowNullableNumber(row, "max_identical_tool_calls"),
	max_tool_calls_per_turn: rowNullableNumber(row, "max_tool_calls_per_turn"),
	handoff_tools: rowString(row, "handoff_tools"),
	metadata_json: rowString(row, "metadata_json"),
	created_at: rowNumber(row, "created_at"),
})

const decodeAgentRow = (row: SqlRow): TenantAgentRecord => ({
	...decodeAgentFields(row),
	id: rowString(row, "id"),
	status: rowString(row, "status") === "archived" ? "archived" : "active",
	version: rowNumber(row, "version"),
	current_version_id: rowString(row, "current_version_id"),
	skill_history: rowString(row, "skill_history"),
	draft_json: rowString(row, "draft_json"),
	updated_at: rowNumber(row, "updated_at"),
	archived_at: rowNullableNumber(row, "archived_at"),
})

const decodeProfileNames = Schema.decodeUnknownSync(
	Schema.fromJsonString(Schema.Array(Schema.String)),
)

/** Whether sessions still start from this version without naming it. */
export const startsSessions = ({ current, experiment, profiles }: TenantSkillUser) =>
	current || experiment || profiles.length > 0

const decodeAgentVersionRow = (row: SqlRow): TenantAgentVersionRecord => ({
	agent_id: rowString(row, "agent_id"),
	version: rowNumber(row, "version"),
	version_id: rowString(row, "version_id"),
	...decodeAgentFields(row),
})

const decodeArtifactRow = (row: SqlRow): TenantArtifactRecord => {
	const pending = rowNullableNumber(row, "pending_version_at")
	const status = rowString(row, "status")
	const access = rowString(row, "public_access")
	const visibility = rowString(row, "publication_visibility")
	return {
		id: rowString(row, "id"),
		workspace_id: rowString(row, "workspace_id"),
		status: status === "active" || status === "deleted" ? status : "",
		version: rowNumber(row, "version"),
		name: rowString(row, "name"),
		manifest: rowString(row, "manifest"),
		capabilities: rowString(row, "capabilities"),
		made_from: rowString(row, "made_from"),
		creation_request: rowString(row, "creation_request"),
		...(rowNumber(row, "pending_creation") ? { pending_creation: true } : {}),
		...(pending !== null && rowNullableNumber(row, "pending_version") === rowNumber(row, "version")
			? { pending_version_at: pending }
			: {}),
		version_request: rowString(row, "version_request"),
		file_count: rowNumber(row, "file_count"),
		total_bytes: rowNumber(row, "total_bytes"),
		reservations: rowNumber(row, "reservations"),
		open_reservation: rowNumber(row, "open_reservation"),
		publication_token: rowString(row, "publication_token"),
		pinned_version: rowNumber(row, "pinned_version"),
		published_at: rowNumber(row, "published_at"),
		public_access: access === "view" || access === "read" || access === "write" ? access : "",
		public_grant: rowString(row, "public_grant"),
		publication_visibility: visibility === "workspace" ? "workspace" : "public",
		created_at: rowNumber(row, "created_at"),
		updated_at: rowNumber(row, "updated_at"),
	}
}

const decodeArtifactVersionRow = (row: SqlRow): TenantArtifactVersionRecord => ({
	artifact_id: rowString(row, "artifact_id"),
	version: rowNumber(row, "version"),
	workspace_id: rowString(row, "workspace_id"),
	manifest: rowString(row, "manifest"),
	capabilities: rowString(row, "capabilities"),
	made_from: rowString(row, "made_from"),
	file_count: rowNumber(row, "file_count"),
	total_bytes: rowNumber(row, "total_bytes"),
	created_at: rowNumber(row, "created_at"),
})

const decodeMemoryStoreRow = (row: SqlRow): TenantMemoryStoreRecord => {
	const status = rowString(row, "status")
	return {
		id: rowString(row, "id"),
		workspace_id: rowString(row, "workspace_id"),
		status: status === "archived" || status === "deleted" ? status : "active",
		name: rowString(row, "name"),
		description: rowString(row, "description"),
		metadata_json: rowString(row, "metadata_json"),
		configuration_version: rowNumber(row, "configuration_version"),
		memory_count: rowNumber(row, "memory_count"),
		layout_version: rowNumber(row, "layout_version"),
		lineage_id: rowString(row, "lineage_id"),
		created_at: rowNumber(row, "created_at"),
		updated_at: rowNumber(row, "updated_at"),
		archived_at: rowNullableNumber(row, "archived_at"),
	}
}

/** The memory record in a stored row. */
export const decodeMemoryRow = (row: SqlRow): TenantMemoryRecord => ({
	id: rowString(row, "id"),
	workspace_id: rowString(row, "workspace_id"),
	memory_store_id: rowString(row, "memory_store_id"),
	path: rowString(row, "path"),
	status: rowString(row, "status") === "deleted" ? "deleted" : "present",
	content: rowString(row, "content"),
	content_sha256: rowString(row, "content_sha256"),
	content_size_bytes: rowNumber(row, "content_size_bytes"),
	version: rowNumber(row, "version"),
	commit_id: rowNullableString(row, "commit_id"),
	session_id: rowNullableString(row, "session_id"),
	created_at: rowNumber(row, "created_at"),
	updated_at: rowNumber(row, "updated_at"),
})

// ─── Store Factory ───────────────────────────────────────────────────────────

/** Creates the SQLite store for files, environments, agents, artifacts, memory stores, and directories. */
export const makeTenantResourceStore = (sql: DoSql, now: () => number) => {
	// ─── Cross-tenant directories (hosted on DEFAULT_WORKSPACE_ID TenantDO) ───

	const registerDirectory = (table: string, col: string, id: string, workspaceId: string) => {
		sql.exec(
			`INSERT INTO ${table} (${col}, workspace_id) VALUES (?, ?) ON CONFLICT(${col}) DO UPDATE SET workspace_id = excluded.workspace_id`,
			id,
			workspaceId,
		)
	}

	const lookupDirectory = (table: string, col: string, id: string): string | null => {
		const row = sqlOne(sql, `SELECT workspace_id FROM ${table} WHERE ${col} = ?`, id)
		return row === undefined ? null : rowString(row, "workspace_id")
	}

	const deleteDirectory = (table: string, col: string, id: string) => {
		sql.exec(`DELETE FROM ${table} WHERE ${col} = ?`, id)
	}

	const registerSessionDirectory = (input: {
		readonly session_id: string
		readonly workspace_id: string
		readonly agent_id?: string
		readonly environment_id?: string
	}): void => {
		sql.exec(
			"INSERT INTO session_directory (session_id, workspace_id, agent_id, environment_id) VALUES (?, ?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET workspace_id = excluded.workspace_id, agent_id = CASE WHEN excluded.agent_id = '' THEN session_directory.agent_id ELSE excluded.agent_id END, environment_id = CASE WHEN excluded.environment_id = '' THEN session_directory.environment_id ELSE excluded.environment_id END",
			input.session_id,
			input.workspace_id,
			input.agent_id ?? "",
			input.environment_id ?? "",
		)
	}

	const listCustodyHolders = (input: {
		readonly kind: "vault" | "session"
		readonly after: string
		readonly limit: number
	}): ReadonlyArray<string> =>
		sqlAll(
			sql,
			input.kind === "vault"
				? "SELECT id AS holder FROM vaults WHERE id > ? ORDER BY id LIMIT ?"
				: "SELECT session_id AS holder FROM session_directory WHERE session_id > ? ORDER BY session_id LIMIT ?",
			input.after,
			Math.max(1, Math.min(input.limit, 500)),
		).map((row) => rowString(row, "holder"))

	const lookupSessionDirectory = (
		sessionId: string,
	): {
		readonly workspace_id: string
		readonly agent_id: string
		readonly environment_id: string
	} | null => {
		const row = sqlOne(
			sql,
			"SELECT workspace_id, agent_id, environment_id FROM session_directory WHERE session_id = ?",
			sessionId,
		)
		return row === undefined
			? null
			: {
					workspace_id: rowString(row, "workspace_id"),
					agent_id: rowString(row, "agent_id"),
					environment_id: rowString(row, "environment_id"),
				}
	}

	const deleteSessionDirectory = (sessionId: string): void => {
		sql.exec("DELETE FROM session_directory WHERE session_id = ?", sessionId)
	}

	// ─── Idempotency helper ──────────────────────────────────────────────────

	const checkIdempotency = (
		scope: string,
		keyHash: string | undefined,
		fingerprint: string | undefined,
	):
		| { readonly state: "none" }
		| { readonly state: "match"; readonly resourceId: string }
		| { readonly state: "conflict" } => {
		if (keyHash === undefined || keyHash === "") {
			return { state: "none" }
		}
		const row = sqlOne(
			sql,
			"SELECT fingerprint, resource_id FROM idempotency_keys WHERE scope = ? AND key_hash = ?",
			scope,
			keyHash,
		)
		if (row === undefined) {
			return { state: "none" }
		}
		if (fingerprint !== undefined && rowString(row, "fingerprint") !== fingerprint) {
			return { state: "conflict" }
		}
		return { state: "match", resourceId: rowString(row, "resource_id") }
	}

	const saveIdempotency = (
		scope: string,
		keyHash: string | undefined,
		fingerprint: string | undefined,
		resourceId: string,
		ts: number,
	) => {
		if (keyHash === undefined || keyHash === "") {
			return
		}
		sql.exec(
			"INSERT OR IGNORE INTO idempotency_keys (scope, key_hash, fingerprint, resource_id, result_json, created_at) VALUES (?, ?, ?, ?, '{}', ?)",
			scope,
			keyHash,
			fingerprint ?? "",
			resourceId,
			ts,
		)
	}

	// ─── Files ───────────────────────────────────────────────────────────────

	const isErasing = (workspaceId: string): boolean =>
		sqlOne(sql, "SELECT 1 FROM workspace_byte_erasure WHERE workspace_id = ?", workspaceId) !==
		undefined

	const confirmResourceEvent = (
		id: string,
		event: "file.created" | "artifact.created" | "artifact.version_added",
		version: number,
	) => {
		switch (event) {
			case "file.created":
				sql.exec("UPDATE files_v2 SET pending_creation_origin = NULL WHERE id = ?", id)
				break
			case "artifact.created":
				sql.exec("UPDATE artifacts_v2 SET pending_creation = 0 WHERE id = ?", id)
				break
			case "artifact.version_added":
				sql.exec(
					"UPDATE artifacts_v2 SET pending_version = NULL, pending_version_at = NULL WHERE id = ? AND pending_version = ?",
					id,
					version,
				)
				break
		}
	}

	const getFile = (id: string): TenantFileRecord | null => {
		const row = sqlOne(sql, "SELECT * FROM files_v2 WHERE id = ?", id)
		return row === undefined ? null : decodeFileRow(row)
	}

	const getFiles = (ids: ReadonlyArray<string>): ReadonlyArray<TenantFileRecord> =>
		sqlAll(
			sql,
			"SELECT * FROM files_v2 WHERE id IN (SELECT value FROM json_each(?))",
			JSON.stringify(ids),
		).map(decodeFileRow)

	const reserveFile = (input: {
		readonly id: string
		readonly workspace_id: string
		readonly now_ms?: number
	}): TenantFileReserveResult =>
		sql.transaction(() => {
			if (isErasing(input.workspace_id)) {
				return { status: "erasing" as const }
			}
			const ts = input.now_ms ?? now()
			const existing = getFile(input.id)
			if (existing !== null && existing.status !== "") {
				return { status: "already_exists" as const, file: existing }
			}
			const nextReservation = (existing?.reservations ?? 0) + 1
			if (existing === null) {
				sql.exec(
					"INSERT INTO files_v2 (id, workspace_id, status, filename, filename_search, content_type, size, sha256, origin_session_id, origin_turn, origin_path, reservations, open_reservation, created_at, updated_at, expires_in_seconds, expires_at, internal) VALUES (?, ?, '', '', '', '', 0, '', '', 0, '', ?, ?, ?, ?, 0, NULL, 0)",
					input.id,
					input.workspace_id,
					nextReservation,
					nextReservation,
					ts,
					ts,
				)
			} else {
				sql.exec(
					"UPDATE files_v2 SET reservations = ?, open_reservation = ?, updated_at = ? WHERE id = ?",
					nextReservation,
					nextReservation,
					ts,
					input.id,
				)
			}
			return { status: "reserved" as const, reservation: nextReservation }
		})

	const expireFileReservation = (id: string, reservation: number, nowMs?: number): boolean =>
		sql.transaction(() => {
			const existing = getFile(id)
			if (
				existing === null ||
				existing.status !== "" ||
				existing.open_reservation !== reservation
			) {
				return false
			}
			sql.exec(
				"UPDATE files_v2 SET open_reservation = 0, updated_at = ? WHERE id = ?",
				nowMs ?? now(),
				id,
			)
			return true
		})

	const createFile = (input: {
		readonly pending_creation_origin?: string
		readonly id: string
		readonly workspace_id: string
		readonly reservation: number
		readonly filename: string
		readonly content_type: string
		readonly size: number
		readonly sha256: string
		readonly origin_session_id: string
		readonly origin_turn: number
		readonly origin_path: string
		readonly expires_in_seconds: number
		readonly internal: boolean
		readonly image_of_session?: string
		readonly now_ms?: number
	}): TenantFileCreateResult =>
		sql.transaction(() => {
			const ts = input.now_ms ?? now()
			const existing = getFile(input.id)
			if (existing !== null && existing.status !== "") {
				return { status: "already_exists" as const, file: existing }
			}
			if (
				existing === null ||
				existing.open_reservation === 0 ||
				existing.open_reservation !== input.reservation
			) {
				return { status: "reservation_lapsed" as const }
			}
			const hasAnyOrigin =
				input.origin_session_id !== "" || input.origin_turn !== 0 || input.origin_path !== ""
			const hasCompleteOrigin =
				input.origin_session_id !== "" && input.origin_turn >= 1 && input.origin_path !== ""
			if (hasAnyOrigin && !hasCompleteOrigin) {
				return { status: "origin_incomplete" as const }
			}
			// A save can outlast its session. The delete marks the session here before it erases its images.
			const deleted = sqlOne(
				sql,
				"SELECT 1 FROM listing WHERE kind = 'session' AND id = ? AND status = ?",
				input.image_of_session ?? input.origin_session_id,
				DELETED,
			)
			if (deleted !== undefined) {
				deleteFile(input.id, ts, input.workspace_id)
				return { status: "session_deleted" as const }
			}
			const expiresAt = input.expires_in_seconds > 0 ? ts + input.expires_in_seconds * 1000 : null
			sql.exec(
				"UPDATE files_v2 SET workspace_id = ?, status = 'ready', filename = ?, filename_search = ?, content_type = ?, size = ?, sha256 = ?, origin_session_id = ?, origin_turn = ?, origin_path = ?, open_reservation = 0, created_at = ?, updated_at = ?, expires_in_seconds = ?, expires_at = ?, internal = ?, pending_creation_origin = ? WHERE id = ?",
				input.workspace_id,
				input.filename,
				normalizeSearch(input.filename),
				input.content_type,
				input.size,
				input.sha256,
				input.image_of_session === undefined
					? input.origin_session_id
					: `${IMAGE_OF_SESSION}${input.image_of_session}`,
				input.origin_turn,
				input.origin_path,
				ts,
				ts,
				input.expires_in_seconds,
				expiresAt,
				input.internal ? 1 : 0,
				input.pending_creation_origin ?? null,
				input.id,
			)
			if (expiresAt !== null) {
				saveAlarmJob(sql, {
					jobId: `${FILE_EXPIRY_JOB_KIND}:${input.id}`,
					kind: FILE_EXPIRY_JOB_KIND,
					dueAt: expiresAt,
					policy: "best_effort",
					maxAttempts: FILE_EXPIRY_ATTEMPTS,
				})
			}
			const file = getFile(input.id)
			if (file === null) {
				throw new Error(`Failed to read created file ${input.id}`)
			}
			return { status: "created" as const, file }
		})

	const queueBytePurge = (
		kind: ByteKind,
		resource: TenantFileRecord | TenantArtifactRecord,
		at: number,
	) =>
		saveAlarmJob(sql, {
			jobId: purgeJobId(kind, resource.id),
			kind: "byte_purge",
			dueAt: at + 1000,
			payload: resource.workspace_id,
			policy: "retry",
		})

	const confirmBytePurge = (kind: ByteKind, id: string) => {
		sql.exec("DELETE FROM alarm_jobs WHERE job_id = ?", purgeJobId(kind, id))
	}

	const deleteFile = (
		id: string,
		nowMs?: number,
		erasingWorkspace?: string,
	): TenantFileRecord | null =>
		sql.transaction(() => {
			const existing = getFile(id)
			if (
				existing === null ||
				(existing.status === "" && existing.workspace_id !== erasingWorkspace)
			) {
				return null
			}
			if (existing.status === "deleted") {
				return existing
			}
			const ts = nowMs ?? now()
			sql.exec(
				"UPDATE files_v2 SET status = 'deleted', open_reservation = 0, updated_at = ? WHERE id = ?",
				ts,
				id,
			)
			queueBytePurge("file", existing, ts)
			return getFile(id)
		})

	/** The file, for a use that outlasts the message it came with: it no longer goes with a session. */
	const keepFile = (id: string): TenantFileRecord | null =>
		sql.transaction(() => {
			sql.exec(
				"UPDATE files_v2 SET origin_session_id = '' WHERE id = ? AND status = 'ready' AND origin_session_id LIKE ?",
				id,
				`${IMAGE_OF_SESSION}%`,
			)
			return getFile(id)
		})

	/** Keeps every image sent inside the session's messages so far. */
	const keepSessionImages = (sessionId: string): void => {
		sql.exec(
			"UPDATE files_v2 SET origin_session_id = '' WHERE origin_session_id = ? AND status = 'ready'",
			`${IMAGE_OF_SESSION}${sessionId}`,
		)
	}

	/**
	 * Deletes a batch of the images that go with a session; true when more are left. The expiry job
	 * of each one updates the listing and publishes the deletion.
	 */
	const deleteSessionImages = (sessionId: string, nowMs: number): boolean =>
		sql.transaction(() => {
			const images = sqlAll(
				sql,
				"SELECT id FROM files_v2 WHERE origin_session_id = ? AND status = 'ready' LIMIT ?",
				`${IMAGE_OF_SESSION}${sessionId}`,
				SESSION_IMAGE_BATCH,
			)
			for (const row of images) {
				const id = rowString(row, "id")
				sql.exec("UPDATE files_v2 SET expires_at = ? WHERE id = ?", nowMs, id)
				deleteFile(id, nowMs)
				saveAlarmJob(sql, {
					jobId: `${FILE_EXPIRY_JOB_KIND}:${id}`,
					kind: FILE_EXPIRY_JOB_KIND,
					dueAt: nowMs,
					policy: "best_effort",
					maxAttempts: FILE_EXPIRY_ATTEMPTS,
				})
			}
			return images.length === SESSION_IMAGE_BATCH
		})

	const listFiles = (options: {
		readonly workspace_id: string
		readonly include_internal?: boolean
		readonly session_id?: string
		readonly filename_contains?: string
		readonly created_from?: number
		readonly created_through?: number
		readonly order?: "asc" | "desc"
		readonly cursor?: string
		readonly limit?: number
		readonly now_ms?: number
	}): TenantFilePage => {
		const limit = Math.max(1, Math.min(options.limit ?? 50, 200))
		const order = options.order ?? "asc"
		const conditions = [
			"workspace_id = ?",
			"status = 'ready'",
			"(expires_at IS NULL OR expires_at > ?)",
		]
		const params: Array<string | number | null> = [options.workspace_id, options.now_ms ?? now()]
		if (options.include_internal !== true) {
			conditions.push("internal = 0")
		}
		if (options.session_id !== undefined && options.session_id !== "") {
			conditions.push("origin_session_id = ?")
			params.push(options.session_id)
		}
		if (options.filename_contains !== undefined && options.filename_contains !== "") {
			conditions.push(containsText("filename_search"))
			params.push(normalizeSearch(options.filename_contains))
		}
		addPageConditions(conditions, params, options, order)
		const dir = order === "desc" ? "DESC" : "ASC"
		const rows = sqlAll(
			sql,
			`SELECT rowid AS _rowid, * FROM files_v2 WHERE ${conditions.join(" AND ")} ORDER BY created_at ${dir}, rowid ${dir} LIMIT ?`,
			...params,
			limit + 1,
		)
		return {
			data: rows.slice(0, limit).map(decodeFileRow),
			next_cursor: nextRowCursor(rows, limit, "_rowid"),
		}
	}

	/** The file that a due expiry job deletes, or deleted on an earlier try; null when it was deleted before that. */
	const expireFile = (jobId: string, nowMs: number): TenantFileRecord | null => {
		const file = getFile(jobId.slice(`${FILE_EXPIRY_JOB_KIND}:`.length))
		if (file === null || file.expires_at === null) {
			return null
		}
		return file.status === "deleted" && file.updated_at < file.expires_at
			? null
			: deleteFile(file.id, nowMs)
	}

	/** Gives a job to each overdue file that has none, as v0.0.9 leaves one stored after a rollback to it. */
	const queueOverdueFiles = (nowMs: number): void => {
		sql.exec(
			`INSERT INTO alarm_jobs (rowid, job_id, kind, due_at, payload_json, attempts, max_attempts, backoff_ms, last_error)
			SELECT random(), '${FILE_EXPIRY_JOB_KIND}:' || id, '${FILE_EXPIRY_JOB_KIND}', expires_at, 'null', 0, ${FILE_EXPIRY_ATTEMPTS}, 5000, NULL FROM files_v2
			WHERE status = 'ready' AND expires_at IS NOT NULL AND expires_at <= ? ON CONFLICT(job_id) DO NOTHING`,
			nowMs,
		)
	}

	// ─── Environments ────────────────────────────────────────────────────────

	const getEnvironmentV2 = (id: string): TenantEnvironmentRecord | null => {
		const row = sqlOne(sql, "SELECT * FROM environments_v2 WHERE id = ?", id)
		return row === undefined ? null : decodeEnvironmentRow(row)
	}

	const createEnvironmentV2 = (input: {
		readonly id: string
		readonly workspace_id: string
		readonly name: string
		readonly description: string | null
		readonly config_json: string
		readonly metadata_json: string
		readonly runner_key_digest?: string
		readonly runner_key_created_at?: number | null
		readonly idempotency_key_hash?: string
		readonly idempotency_fingerprint?: string
		readonly now_ms?: number
	}): TenantEnvironmentCreateResult =>
		sql.transaction(() => {
			if (isErasing(input.workspace_id)) {
				return { status: "erasing" as const }
			}
			const ts = input.now_ms ?? now()
			const scope = `environment:create:${input.workspace_id}`
			const idem = checkIdempotency(
				scope,
				input.idempotency_key_hash,
				input.idempotency_fingerprint,
			)
			if (idem.state === "conflict") {
				return { status: "conflict" as const }
			}
			if (idem.state === "match") {
				const found = getEnvironmentV2(idem.resourceId)
				if (found !== null) {
					return { status: "reused" as const, environment: found }
				}
			}
			const existing = getEnvironmentV2(input.id)
			if (existing !== null) {
				return { status: "already_exists" as const }
			}
			sql.exec(
				"INSERT INTO environments_v2 (id, workspace_id, status, version, name, name_search, description, config_json, metadata_json, runner_key_digest, runner_key_created_at, created_at, updated_at, archived_at) VALUES (?, ?, 'active', 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)",
				input.id,
				input.workspace_id,
				input.name,
				normalizeSearch(input.name),
				input.description,
				input.config_json,
				input.metadata_json,
				input.runner_key_digest ?? "",
				input.runner_key_created_at ?? null,
				ts,
				ts,
			)
			saveIdempotency(
				scope,
				input.idempotency_key_hash,
				input.idempotency_fingerprint,
				input.id,
				ts,
			)
			const created = getEnvironmentV2(input.id)
			if (created === null) {
				throw new Error(`Failed to read created environment ${input.id}`)
			}
			return { status: "created" as const, environment: created }
		})

	const updateEnvironmentV2 = (input: {
		readonly id: string
		readonly expected_version: number | null
		readonly name?: string
		readonly description?: string | null
		readonly config_json?: string
		readonly config_type?: string
		readonly current_config_type?: string
		readonly metadata_json?: string
		readonly now_ms?: number
	}): TenantEnvironmentMutationResult =>
		sql.transaction(() => {
			const existing = getEnvironmentV2(input.id)
			if (existing === null || existing.status === "deleted") {
				return { status: "not_found" as const }
			}
			if (existing.status === "archived") {
				return { status: "archived" as const }
			}
			if (input.expected_version !== null && existing.version !== input.expected_version) {
				return { status: "version_conflict" as const }
			}
			if (
				input.config_type !== undefined &&
				input.current_config_type !== undefined &&
				input.config_type !== input.current_config_type
			) {
				return { status: "type_change" as const }
			}
			const ts = input.now_ms ?? now()
			const nextName = input.name ?? existing.name
			const nextDesc = input.description === undefined ? existing.description : input.description
			const nextConfig = input.config_json ?? existing.config_json
			const nextMeta = input.metadata_json ?? existing.metadata_json
			sql.exec(
				"UPDATE environments_v2 SET version = version + 1, name = ?, name_search = ?, description = ?, config_json = ?, metadata_json = ?, updated_at = ? WHERE id = ?",
				nextName,
				normalizeSearch(nextName),
				nextDesc,
				nextConfig,
				nextMeta,
				ts,
				input.id,
			)
			const updated = getEnvironmentV2(input.id)
			if (updated === null) {
				throw new Error(`Failed to read updated environment ${input.id}`)
			}
			return { status: "ok" as const, environment: updated }
		})

	const setEnvironmentRunnerKey = (input: {
		readonly id: string
		readonly digest: string
		readonly is_self_hosted: boolean
		readonly now_ms?: number
	}): TenantEnvironmentMutationResult =>
		sql.transaction(() => {
			const existing = getEnvironmentV2(input.id)
			if (existing === null || existing.status === "deleted") {
				return { status: "not_found" as const }
			}
			// An empty digest revokes the key, which an archived environment's runners still use.
			if (existing.status === "archived" && input.digest !== "") {
				return { status: "archived" as const }
			}
			if (!input.is_self_hosted) {
				return { status: "runner_key_needs_self_hosted" as const }
			}
			const ts = input.now_ms ?? now()
			sql.exec(
				"UPDATE environments_v2 SET runner_key_digest = ?, runner_key_created_at = ?, updated_at = ? WHERE id = ?",
				input.digest,
				ts,
				ts,
				input.id,
			)
			const updated = getEnvironmentV2(input.id)
			if (updated === null) {
				throw new Error(`Failed to read environment ${input.id}`)
			}
			return { status: "ok" as const, environment: updated }
		})

	/** A claim is written before its Automation is listed, so only a listing that is not live frees it. */
	const findLiveAutomationUsing = (
		kind:
			| "agent"
			| "agent_version"
			| "artifact"
			| "environment"
			| "memory_store"
			| "memory_store_read",
		id: string,
	) => {
		const row = sqlOne(
			sql,
			"SELECT refs.automation_id AS automation_id FROM automation_resource_refs AS refs LEFT JOIN listing ON listing.kind = 'automation' AND listing.id = refs.automation_id WHERE refs.resource_kind = ? AND refs.resource_id = ? AND (listing.id IS NULL OR listing.status = 0) ORDER BY refs.automation_id ASC LIMIT 1",
			kind,
			id,
		)
		return row === undefined
			? undefined
			: { status: "in_use" as const, automation_id: rowString(row, "automation_id") }
	}

	const archiveEnvironmentV2 = (input: {
		readonly id: string
		readonly expected_version?: number | null
		readonly now_ms?: number
	}): TenantEnvironmentMutationResult =>
		sql.transaction(() => {
			const existing = getEnvironmentV2(input.id)
			if (existing === null || existing.status === "deleted") {
				return { status: "not_found" as const }
			}
			if (
				input.expected_version !== undefined &&
				input.expected_version !== null &&
				existing.version !== input.expected_version
			) {
				return { status: "version_conflict" as const }
			}
			if (existing.status === "archived") {
				return { status: "ok" as const, environment: existing }
			}
			const inUse = findLiveAutomationUsing("environment", input.id)
			if (inUse !== undefined) {
				return inUse
			}
			const ts = input.now_ms ?? now()
			sql.exec(
				"UPDATE environments_v2 SET status = 'archived', archived_at = ?, updated_at = ? WHERE id = ?",
				ts,
				ts,
				input.id,
			)
			const updated = getEnvironmentV2(input.id)
			if (updated === null) {
				throw new Error(`Failed to read archived environment ${input.id}`)
			}
			return { status: "ok" as const, environment: updated }
		})

	const deleteEnvironmentV2 = (id: string, nowMs?: number): TenantEnvironmentDeletion =>
		sql.transaction(() => {
			const existing = getEnvironmentV2(id)
			if (existing === null) {
				return null
			}
			if (existing.status === "deleted") {
				return existing
			}
			const inUse = findLiveAutomationUsing("environment", id)
			if (inUse !== undefined) {
				return inUse
			}
			const ts = nowMs ?? now()
			sql.exec("UPDATE environments_v2 SET status = 'deleted', updated_at = ? WHERE id = ?", ts, id)
			return getEnvironmentV2(id)
		})

	/** Every Environment the workspace ever had, deleted ones too: their stored setup layers outlive them. */
	const pageEnvironmentIds = (
		workspaceId: string,
		after: { readonly id: string; readonly created_at: number } | null,
		limit: number,
	): ReadonlyArray<{ readonly id: string; readonly created_at: number }> =>
		sqlAll(
			sql,
			"SELECT id, created_at FROM environments_v2 WHERE workspace_id = ? AND (created_at, id) > (?, ?) ORDER BY created_at, id LIMIT ?",
			workspaceId,
			after?.created_at ?? -1,
			after?.id ?? "",
			limit,
		).map((row) => ({ id: rowString(row, "id"), created_at: rowNumber(row, "created_at") }))

	const listEnvironmentsV2 = (options: {
		readonly workspace_id: string
		readonly include_archived?: boolean
		readonly name_contains?: string
		readonly created_from?: number
		readonly created_through?: number
		readonly order?: "asc" | "desc"
		readonly cursor?: string
		readonly limit?: number
	}): TenantEnvironmentPage => {
		const limit = Math.max(1, Math.min(options.limit ?? 50, 200))
		const order = options.order ?? "asc"
		const conditions = ["workspace_id = ?", "status != 'deleted'"]
		const params: Array<string | number | null> = [options.workspace_id]
		if (options.include_archived !== true) {
			conditions.push("status = 'active'")
		}
		if (options.name_contains !== undefined && options.name_contains !== "") {
			conditions.push(containsText("name_search"))
			params.push(normalizeSearch(options.name_contains))
		}
		addPageConditions(conditions, params, options, order)
		const dir = order === "desc" ? "DESC" : "ASC"
		const { rows, has_more } = readPage(
			sql.exec(
				`SELECT rowid AS _rowid, * FROM environments_v2 WHERE ${conditions.join(" AND ")} ORDER BY created_at ${dir}, rowid ${dir} LIMIT ?`,
				...params,
				limit + 1,
			),
			limit,
		)
		const last = rows.at(-1)
		return {
			data: rows.map(decodeEnvironmentRow),
			next_cursor: has_more && last !== undefined ? rowCursor(last, "_rowid") : null,
		}
	}

	// ─── Agents ──────────────────────────────────────────────────────────────

	const versionFields =
		"workspace_id, name, harness, replies_only, model_id, provider_credential_id, model_effort, model_fallbacks, has_system, system, has_description, description, mcp_servers, tools, skills, subagents, requires_action_timeout_seconds, git_identity, default_model_spend_limit_micro_usd, memory_stores, turn_timeout_seconds, stream_idle_timeout_seconds, max_identical_tool_calls, max_tool_calls_per_turn, handoff_tools, metadata_json"
	const recordAgentVersion = (id: string) =>
		sql.exec(
			`INSERT INTO agent_versions_v2 (agent_id, version, version_id, ${versionFields}, created_at)
 SELECT id, version, current_version_id, ${versionFields}, updated_at FROM agents_v2 WHERE id=?`,
			id,
		)
	const getAgentV2 = (id: string): TenantAgentRecord | null => {
		const row = sqlOne(
			sql,
			"SELECT a.*, e.id AS experiment_id,e.baseline,e.share FROM agents_v2 a LEFT JOIN agent_experiments e ON e.agent_id=a.id AND e.state='running' WHERE a.id = ?",
			id,
		)
		if (row === undefined) {
			return null
		}
		const experimentId = rowNullableString(row, "experiment_id")
		return experimentId === null
			? decodeAgentRow(row)
			: {
					...decodeAgentRow(row),
					experiment: {
						id: experimentId,
						baseline: rowNumber(row, "baseline"),
						share: rowNumber(row, "share"),
					},
				}
	}

	const getAgentVersionV2 = (agentId: string, version: number): TenantAgentVersionRecord | null => {
		const row = sqlOne(
			sql,
			"SELECT * FROM agent_versions_v2 WHERE agent_id = ? AND version = ?",
			agentId,
			version,
		)
		return row === undefined ? null : decodeAgentVersionRow(row)
	}

	const createAgentV2 = (input: {
		readonly guard_name?: boolean
		readonly id: string
		readonly workspace_id: string
		readonly version_id: string
		readonly name: string
		readonly harness: string
		readonly replies_only: boolean
		readonly model_id: string
		readonly provider_credential_id: string
		readonly model_effort: string
		readonly model_fallbacks?: string
		readonly has_system: boolean
		readonly system: string
		readonly has_description: boolean
		readonly description: string
		readonly mcp_servers: string
		readonly tools: string
		readonly skills: string
		readonly skill_history: string
		readonly subagents: string
		readonly requires_action_timeout_seconds?: number
		readonly git_identity?: string
		readonly default_model_spend_limit_micro_usd?: number | null
		readonly memory_stores?: string
		readonly turn_timeout_seconds?: number | null
		readonly stream_idle_timeout_seconds?: number | null
		readonly max_identical_tool_calls?: number | null
		readonly max_tool_calls_per_turn?: number | null
		readonly handoff_tools?: string
		readonly metadata_json: string
		readonly idempotency_key_hash?: string
		readonly idempotency_fingerprint?: string
		readonly now_ms?: number
	}): TenantAgentCreateResult =>
		sql.transaction(() => {
			if (isErasing(input.workspace_id)) {
				return { status: "erasing" as const }
			}
			const ts = input.now_ms ?? now()
			const scope = `agent:create:${input.workspace_id}`
			const idem = checkIdempotency(
				scope,
				input.idempotency_key_hash,
				input.idempotency_fingerprint,
			)
			if (idem.state === "conflict") {
				return { status: "conflict" as const }
			}
			if (idem.state === "match") {
				const found = getAgentV2(idem.resourceId)
				if (found !== null) {
					return { status: "reused" as const, agent: found }
				}
			}
			const existing = getAgentV2(input.id)
			if (existing !== null) {
				return { status: "already_exists" as const }
			}
			if (
				input.guard_name &&
				sqlOne(
					sql,
					"SELECT 1 FROM agents_v2 WHERE workspace_id = ? AND status = 'active' AND name_search = ? LIMIT 1",
					input.workspace_id,
					normalizeSearch(input.name),
				) !== undefined
			) {
				return { status: "name_taken" as const }
			}
			sql.exec(
				"INSERT INTO agents_v2 (id, workspace_id, status, version, current_version_id, name, name_search, harness, replies_only, model_id, provider_credential_id, model_effort, model_fallbacks, has_system, system, has_description, description, mcp_servers, tools, skills, skill_history, subagents, requires_action_timeout_seconds, git_identity, default_model_spend_limit_micro_usd, memory_stores, turn_timeout_seconds, stream_idle_timeout_seconds, max_identical_tool_calls, max_tool_calls_per_turn, handoff_tools, metadata_json, created_at, updated_at, archived_at) VALUES (?, ?, 'active', 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)",
				input.id,
				input.workspace_id,
				input.version_id,
				input.name,
				normalizeSearch(input.name),
				input.harness,
				input.replies_only ? 1 : 0,
				input.model_id,
				input.provider_credential_id,
				input.model_effort,
				input.model_fallbacks ?? "[]",
				input.has_system ? 1 : 0,
				input.system,
				input.has_description ? 1 : 0,
				input.description,
				input.mcp_servers,
				input.tools,
				input.skills,
				input.skill_history,
				input.subagents,
				input.requires_action_timeout_seconds ?? 0,
				input.git_identity ?? "",
				input.default_model_spend_limit_micro_usd ?? null,
				input.memory_stores ?? "[]",
				input.turn_timeout_seconds ?? null,
				input.stream_idle_timeout_seconds ?? null,
				input.max_identical_tool_calls ?? null,
				input.max_tool_calls_per_turn ?? null,
				input.handoff_tools ?? "[]",
				input.metadata_json,
				ts,
				ts,
			)
			recordAgentVersion(input.id)
			saveIdempotency(
				scope,
				input.idempotency_key_hash,
				input.idempotency_fingerprint,
				input.id,
				ts,
			)
			const created = getAgentV2(input.id)
			if (created === null) {
				throw new Error(`Failed to read created agent ${input.id}`)
			}
			return { status: "created" as const, agent: created }
		})

	const updateAgentV2 = (input: {
		readonly id: string
		readonly expected_version: number
		readonly version_id: string
		readonly name: string
		readonly harness: string
		readonly replies_only: boolean
		readonly model_id: string
		readonly provider_credential_id: string
		readonly model_effort: string
		readonly model_fallbacks?: string
		readonly has_system: boolean
		readonly system: string
		readonly has_description: boolean
		readonly description: string
		readonly mcp_servers: string
		readonly tools: string
		readonly skills: string
		readonly skill_history: string
		readonly subagents: string
		readonly requires_action_timeout_seconds?: number
		readonly git_identity?: string
		readonly default_model_spend_limit_micro_usd?: number | null
		readonly memory_stores?: string
		readonly turn_timeout_seconds?: number | null
		readonly stream_idle_timeout_seconds?: number | null
		readonly max_identical_tool_calls?: number | null
		readonly max_tool_calls_per_turn?: number | null
		readonly handoff_tools?: string
		readonly experiment?: ExperimentChange
		/** Drop the draft in the same transaction that publishes it. */
		readonly clear_draft?: boolean
		readonly metadata_json: string
		readonly now_ms?: number
	}): TenantAgentMutationResult =>
		sql.transaction(() => {
			const existing = getAgentV2(input.id)
			if (existing === null) {
				return { status: "not_found" as const }
			}
			if (existing.status === "archived") {
				return { status: "archived" as const }
			}
			if (existing.version !== input.expected_version) {
				return { status: "version_conflict" as const }
			}
			const ts = input.now_ms ?? now()
			if (
				!admitPublication(sql, input.id, existing.version, existing.draft_json, input.experiment)
			) {
				return { status: "version_conflict" as const }
			}
			const nextVersion = existing.version + 1
			if (input.experiment?.type !== "apply") {
				moveFollowingProfiles(sql, existing.workspace_id, input.id, nextVersion)
			}
			sql.exec(
				"UPDATE agents_v2 SET version = ?, current_version_id = ?, name = ?, name_search = ?, harness = ?, replies_only = ?, model_id = ?, provider_credential_id = ?, model_effort = ?, model_fallbacks = ?, has_system = ?, system = ?, has_description = ?, description = ?, mcp_servers = ?, tools = ?, skills = ?, skill_history = ?, subagents = ?, requires_action_timeout_seconds = ?, git_identity = ?, default_model_spend_limit_micro_usd = ?, memory_stores = ?, turn_timeout_seconds = ?, stream_idle_timeout_seconds = ?, max_identical_tool_calls = ?, max_tool_calls_per_turn = ?, handoff_tools = ?, metadata_json = ?, updated_at = ? WHERE id = ?",
				nextVersion,
				input.version_id,
				input.name,
				normalizeSearch(input.name),
				input.harness,
				input.replies_only ? 1 : 0,
				input.model_id,
				input.provider_credential_id,
				input.model_effort,
				input.model_fallbacks ?? "[]",
				input.has_system ? 1 : 0,
				input.system,
				input.has_description ? 1 : 0,
				input.description,
				input.mcp_servers,
				input.tools,
				input.skills,
				input.skill_history,
				input.subagents,
				input.requires_action_timeout_seconds ?? 0,
				input.git_identity ?? "",
				input.default_model_spend_limit_micro_usd ?? null,
				input.memory_stores ?? "[]",
				input.turn_timeout_seconds ?? null,
				input.stream_idle_timeout_seconds ?? null,
				input.max_identical_tool_calls ?? null,
				input.max_tool_calls_per_turn ?? null,
				input.handoff_tools ?? "[]",
				input.metadata_json,
				ts,
				input.id,
			)
			recordAgentVersion(input.id)
			if (input.clear_draft === true) {
				sql.exec("UPDATE agents_v2 SET draft_json = '' WHERE id = ?", input.id)
			}
			const updated = getAgentV2(input.id)
			if (updated === null) {
				throw new Error(`Failed to read updated agent ${input.id}`)
			}
			return { status: "ok" as const, agent: updated }
		})

	/** Keeps the agent's draft ("" removes it). It is not a version: the agent's version and sessions stay as they are. */
	const setAgentDraftV2 = (input: {
		readonly id: string
		readonly expected_version: number
		readonly draft_json: string
	}): TenantAgentMutationResult =>
		sql.transaction(() => {
			const existing = getAgentV2(input.id)
			if (existing === null) {
				return { status: "not_found" as const }
			}
			if (existing.status === "archived") {
				return { status: "archived" as const }
			}
			if (existing.version !== input.expected_version) {
				return { status: "version_conflict" as const }
			}
			sql.exec("UPDATE agents_v2 SET draft_json = ? WHERE id = ?", input.draft_json, input.id)
			const saved = getAgentV2(input.id)
			if (saved === null) {
				throw new Error(`Failed to read agent ${input.id}`)
			}
			return { status: "ok" as const, agent: saved }
		})

	const archiveAgentV2 = (input: {
		readonly id: string
		readonly expected_version?: number | null
		readonly now_ms?: number
	}): TenantAgentMutationResult =>
		sql.transaction(() => {
			const existing = getAgentV2(input.id)
			if (existing === null) {
				return { status: "not_found" as const }
			}
			if (
				input.expected_version !== undefined &&
				input.expected_version !== null &&
				existing.version !== input.expected_version
			) {
				return { status: "version_conflict" as const }
			}
			if (existing.status === "archived") {
				return { status: "ok" as const, agent: existing }
			}
			const inUse = findLiveAutomationUsing("agent", input.id)
			if (inUse !== undefined) {
				return inUse
			}
			const ts = input.now_ms ?? now()
			sql.exec(
				"UPDATE agents_v2 SET status = 'archived', archived_at = ?, updated_at = ? WHERE id = ?",
				ts,
				ts,
				input.id,
			)
			const updated = getAgentV2(input.id)
			if (updated === null) {
				throw new Error(`Failed to read archived agent ${input.id}`)
			}
			return { status: "ok" as const, agent: updated }
		})

	const listAgentsV2 = (options: {
		readonly workspace_id: string
		readonly include_archived?: boolean
		readonly model_id?: string
		readonly name_contains?: string
		readonly created_from?: number
		readonly created_through?: number
		readonly order?: "asc" | "desc"
		readonly cursor?: string
		readonly limit?: number
	}): TenantAgentPage => {
		const limit = Math.max(1, Math.min(options.limit ?? 50, 200))
		const order = options.order ?? "asc"
		const conditions = ["workspace_id = ?"]
		const params: Array<string | number | null> = [options.workspace_id]
		if (options.include_archived !== true) {
			conditions.push("status = 'active'")
		}
		if (options.model_id !== undefined) {
			conditions.push("model_id = ?")
			params.push(options.model_id)
		}
		if (options.name_contains !== undefined && options.name_contains !== "") {
			conditions.push(containsText("name_search"))
			params.push(normalizeSearch(options.name_contains))
		}
		addPageConditions(conditions, params, options, order)
		const dir = order === "desc" ? "DESC" : "ASC"
		const { rows, has_more } = readPage(
			sql.exec(
				`SELECT rowid AS _rowid, * FROM agents_v2 WHERE ${conditions.join(" AND ")} ORDER BY created_at ${dir}, rowid ${dir} LIMIT ?`,
				...params,
				limit + 1,
			),
			limit,
		)
		const last = rows.at(-1)
		return {
			data: rows.map(decodeAgentRow),
			next_cursor: has_more && last !== undefined ? rowCursor(last, "_rowid") : null,
		}
	}

	const listAgentVersionsV2 = (options: {
		readonly agent_id: string
		readonly order?: "asc" | "desc"
		readonly after_version?: number
		readonly limit?: number
	}): TenantAgentVersionPage => {
		const limit = Math.max(1, Math.min(options.limit ?? 50, 200))
		const order = options.order ?? "asc"
		const conditions = ["agent_id = ?"]
		const params: Array<string | number | null> = [options.agent_id]
		if (options.after_version !== undefined) {
			conditions.push(order === "desc" ? "version < ?" : "version > ?")
			params.push(options.after_version)
		}
		const dir = order === "desc" ? "DESC" : "ASC"
		const { rows, has_more } = readPage(
			sql.exec(
				`SELECT * FROM agent_versions_v2 WHERE ${conditions.join(" AND ")} ORDER BY version ${dir} LIMIT ?`,
				...params,
				limit + 1,
			),
			limit,
		)
		const last = rows.at(-1)
		return {
			data: rows.map(decodeAgentVersionRow),
			next_cursor: has_more && last !== undefined ? String(rowNumber(last, "version")) : null,
		}
	}

	// ─── Artifacts ───────────────────────────────────────────────────────────

	const getArtifactV2 = (id: string): TenantArtifactRecord | null => {
		const row = sqlOne(sql, "SELECT * FROM artifacts_v2 WHERE id = ?", id)
		return row === undefined ? null : decodeArtifactRow(row)
	}

	const getArtifactVersionV2 = (
		artifactId: string,
		version: number,
	): TenantArtifactVersionRecord | null => {
		const row = sqlOne(
			sql,
			"SELECT * FROM artifact_versions_v2 WHERE artifact_id = ? AND version = ?",
			artifactId,
			version,
		)
		return row === undefined ? null : decodeArtifactVersionRow(row)
	}

	const reserveArtifactV2 = (input: {
		readonly id: string
		readonly workspace_id: string
		readonly now_ms?: number
	}): TenantArtifactReserveResult =>
		sql.transaction(() => {
			if (isErasing(input.workspace_id)) {
				return { status: "erasing" as const }
			}
			const ts = input.now_ms ?? now()
			const existing = getArtifactV2(input.id)
			if (existing !== null && existing.status !== "") {
				return { status: "already_exists" as const, artifact: existing }
			}
			const nextReservation = (existing?.reservations ?? 0) + 1
			if (existing === null) {
				sql.exec(
					"INSERT INTO artifacts_v2 (id, workspace_id, status, version, name, name_search, manifest, capabilities, made_from, creation_request, version_request, file_count, total_bytes, reservations, open_reservation, publication_token, pinned_version, published_at, public_access, public_grant, publication_visibility, created_at, updated_at) VALUES (?, ?, '', 0, '', '', '', '', '', '', '', 0, 0, ?, ?, '', 0, 0, '', '', 'public', ?, ?)",
					input.id,
					input.workspace_id,
					nextReservation,
					nextReservation,
					ts,
					ts,
				)
			} else {
				sql.exec(
					"UPDATE artifacts_v2 SET reservations = ?, open_reservation = ?, updated_at = ? WHERE id = ?",
					nextReservation,
					nextReservation,
					ts,
					input.id,
				)
			}
			return { status: "reserved" as const, reservation: nextReservation }
		})

	const expireArtifactReservationV2 = (id: string, reservation: number, nowMs?: number): boolean =>
		sql.transaction(() => {
			const existing = getArtifactV2(id)
			if (
				existing === null ||
				existing.status !== "" ||
				existing.open_reservation !== reservation
			) {
				return false
			}
			sql.exec(
				"UPDATE artifacts_v2 SET open_reservation = 0, updated_at = ? WHERE id = ?",
				nowMs ?? now(),
				id,
			)
			return true
		})

	const createArtifactV2 = (input: {
		readonly pending_creation?: boolean
		readonly id: string
		readonly workspace_id: string
		readonly reservation: number
		readonly name: string
		readonly manifest: string
		readonly capabilities: string
		readonly made_from: string
		readonly creation_request: string
		readonly file_count: number
		readonly total_bytes: number
		readonly now_ms?: number
	}): TenantArtifactMutationResult =>
		sql.transaction(() => {
			const ts = input.now_ms ?? now()
			const existing = getArtifactV2(input.id)
			if (existing !== null && existing.status !== "") {
				return { status: "already_exists" as const, artifact: existing }
			}
			if (
				existing === null ||
				existing.open_reservation === 0 ||
				existing.open_reservation !== input.reservation
			) {
				return { status: "reservation_lapsed" as const }
			}
			sql.exec(
				"UPDATE artifacts_v2 SET workspace_id = ?, status = 'active', version = 1, name = ?, name_search = ?, manifest = ?, capabilities = ?, made_from = ?, creation_request = ?, pending_creation = ?, file_count = ?, total_bytes = ?, open_reservation = 0, created_at = ?, updated_at = ? WHERE id = ?",
				input.workspace_id,
				input.name,
				normalizeSearch(input.name),
				input.manifest,
				input.capabilities,
				input.made_from,
				input.creation_request,
				input.pending_creation ? 1 : 0,
				input.file_count,
				input.total_bytes,
				ts,
				ts,
				input.id,
			)
			sql.exec(
				"INSERT INTO artifact_versions_v2 (artifact_id, version, workspace_id, manifest, capabilities, made_from, file_count, total_bytes, created_at) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?)",
				input.id,
				input.workspace_id,
				input.manifest,
				input.capabilities,
				input.made_from,
				input.file_count,
				input.total_bytes,
				ts,
			)
			const created = getArtifactV2(input.id)
			if (created === null) {
				throw new Error(`Failed to read created artifact ${input.id}`)
			}
			return { status: "ok" as const, artifact: created }
		})

	const addArtifactVersionV2 = (input: {
		readonly publish_version?: boolean
		readonly id: string
		readonly expected_version: number
		readonly manifest: string
		readonly capabilities: string
		readonly made_from: string
		readonly version_request: string
		readonly file_count: number
		readonly total_bytes: number
		readonly now_ms?: number
	}): TenantArtifactMutationResult =>
		sql.transaction(() => {
			const existing = getArtifactV2(input.id)
			if (existing === null || existing.status !== "active") {
				return { status: "not_found" as const }
			}
			if (
				existing.version !== input.expected_version ||
				existing.pending_version_at !== undefined
			) {
				return { status: "version_conflict" as const }
			}
			const ts = input.now_ms ?? now()
			const nextVersion = existing.version + 1
			sql.exec(
				"UPDATE artifacts_v2 SET version = ?, manifest = ?, capabilities = ?, made_from = ?, version_request = ?, pending_version = ?, pending_version_at = ?, file_count = ?, total_bytes = ?, updated_at = ? WHERE id = ?",
				nextVersion,
				input.manifest,
				input.capabilities,
				input.made_from,
				input.version_request,
				input.publish_version ? nextVersion : null,
				input.publish_version ? ts : null,
				input.file_count,
				input.total_bytes,
				ts,
				input.id,
			)
			sql.exec(
				"INSERT INTO artifact_versions_v2 (artifact_id, version, workspace_id, manifest, capabilities, made_from, file_count, total_bytes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				input.id,
				nextVersion,
				existing.workspace_id,
				input.manifest,
				input.capabilities,
				input.made_from,
				input.file_count,
				input.total_bytes,
				ts,
			)
			const updated = getArtifactV2(input.id)
			if (updated === null) {
				throw new Error(`Failed to read updated artifact ${input.id}`)
			}
			return { status: "ok" as const, artifact: updated }
		})

	const deleteArtifactV2 = (
		id: string,
		nowMs?: number,
		erasingWorkspace?: string,
	): TenantArtifactRecord | null =>
		sql.transaction(() => {
			const existing = getArtifactV2(id)
			if (
				existing === null ||
				(existing.status === "" && existing.workspace_id !== erasingWorkspace)
			) {
				return null
			}
			if (existing.status === "deleted") {
				return existing
			}
			const ts = nowMs ?? now()
			sql.exec(
				"UPDATE artifacts_v2 SET status = 'deleted', open_reservation = 0, publication_token = '', pinned_version = 0, published_at = 0, public_access = '', public_grant = '', updated_at = ? WHERE id = ?",
				ts,
				id,
			)
			queueBytePurge("artifact", existing, ts)
			return getArtifactV2(id)
		})

	/** The versions of active Agents that have the artifact as a skill, those nothing starts included. */
	const skillUsers = (workspaceId: string, artifactId: string): ReadonlyArray<TenantSkillUser> =>
		sqlAll(
			sql,
			`SELECT a.id, a.name, v.version, v.version = a.version AS current,
 EXISTS(SELECT 1 FROM agent_experiments e WHERE e.agent_id = a.id AND e.state = 'running' AND e.baseline = v.version) AS experiment,
 (SELECT json_group_array(p.name) FROM agent_profiles p WHERE p.workspace_id = a.workspace_id AND p.agent_id = a.id AND p.version = v.version) AS profiles
 FROM agents_v2 a JOIN agent_versions_v2 v ON v.agent_id = a.id
 WHERE a.workspace_id = ? AND a.status = 'active' AND instr(v.skills, ?) > 0
 ORDER BY a.created_at, a.id, v.version`,
			workspaceId,
			JSON.stringify(artifactId),
		).map((row) => ({
			agent_id: rowString(row, "id"),
			name: rowString(row, "name"),
			version: rowNumber(row, "version"),
			current: rowNumber(row, "current") !== 0,
			experiment: rowNumber(row, "experiment") !== 0,
			profiles: decodeProfileNames(rowString(row, "profiles")),
		}))

	/** Checks and deletes in one transaction, so that nothing saved meanwhile loses the artifact. */
	const deleteUnusedArtifact = (
		workspaceId: string,
		id: string,
		nowMs?: number,
	): TenantArtifactDeletion =>
		sql.transaction(() => {
			const versions = skillUsers(workspaceId, id)
			const users = versions.filter(startsSessions)
			if (users.length > 0) {
				return { status: "has_skill_users" as const, users }
			}
			for (const { agent_id, version } of versions) {
				const pinned = findLiveAutomationUsing("agent_version", agentVersionRef(agent_id, version))
				if (pinned !== undefined) {
					return pinned
				}
			}
			return findLiveAutomationUsing("artifact", id) ?? deleteArtifactV2(id, nowMs)
		})

	const deleteUnusedArtifactIfVersion = (
		workspaceId: string,
		id: string,
		expectedVersion: number,
		nowMs?: number,
	): TenantConditionalArtifactDeletion =>
		sql.transaction(() => {
			const current = getArtifactV2(id)
			if (current === null || current.status === "" || current.workspace_id !== workspaceId) {
				return null
			}
			if (current.version !== expectedVersion) {
				return { status: "version_conflict", version: current.version }
			}
			return deleteUnusedArtifact(workspaceId, id, nowMs)
		})

	const ownedBytePurge = (jobId: string, workspaceJson: string) => {
		const kind: ByteKind = jobId.startsWith("byte_purge:file:") ? "file" : "artifact"
		const id = jobId.slice(`byte_purge:${kind}:`.length)
		const row = kind === "file" ? getFile(id) : getArtifactV2(id)
		if (
			row?.status !== "deleted" ||
			JSON.stringify(row.workspace_id) !== workspaceJson ||
			jobId !== purgeJobId(kind, id)
		) {
			throw new Error("Byte purge owner unavailable")
		}
		return { kind, id, deletedAt: row.updated_at }
	}

	/** From here the workspace takes no new session, automation, file, artifact or other resource. */
	const beginRecordErasure = (workspaceId: string): void => {
		sql.exec("INSERT OR IGNORE INTO workspace_byte_erasure(workspace_id) VALUES (?)", workspaceId)
	}

	const eraseWorkspaceBytePage = (workspaceId: string, at: number) => {
		const pending = () =>
			sqlAll(
				sql,
				"SELECT job_id, payload_json FROM alarm_jobs WHERE kind = 'byte_purge' AND payload_json = ? ORDER BY job_id LIMIT 25",
				JSON.stringify(workspaceId),
			).map((row) => ownedBytePurge(rowString(row, "job_id"), rowString(row, "payload_json")))
		const previous = pending()
		if (previous.length > 0) {
			return previous
		}
		const resources = sqlAll(
			sql,
			"SELECT id, 'file' AS kind FROM files_v2 WHERE workspace_id = ? AND status != 'deleted' UNION ALL SELECT id, 'artifact' AS kind FROM artifacts_v2 WHERE workspace_id = ? AND status != 'deleted' LIMIT 25",
			workspaceId,
			workspaceId,
		)
		for (const row of resources) {
			const remove = rowString(row, "kind") === "file" ? deleteFile : deleteArtifactV2
			remove(rowString(row, "id"), at, workspaceId)
		}
		return pending()
	}

	const listArtifactsV2 = (options: {
		readonly workspace_id: string
		readonly name_contains?: string
		readonly created_from?: number
		readonly created_through?: number
		readonly order?: "asc" | "desc"
		readonly cursor?: string
		readonly limit?: number
	}): TenantArtifactPage => {
		const limit = Math.max(1, Math.min(options.limit ?? 50, 200))
		const order = options.order ?? "asc"
		const conditions = ["workspace_id = ?", "status = 'active'"]
		const params: Array<string | number | null> = [options.workspace_id]
		if (options.name_contains !== undefined && options.name_contains !== "") {
			conditions.push(containsText("name_search"))
			params.push(normalizeSearch(options.name_contains))
		}
		addPageConditions(conditions, params, options, order)
		const dir = order === "desc" ? "DESC" : "ASC"
		const rows = sqlAll(
			sql,
			`SELECT rowid AS _rowid, * FROM artifacts_v2 WHERE ${conditions.join(" AND ")} ORDER BY created_at ${dir}, rowid ${dir} LIMIT ?`,
			...params,
			limit + 1,
		)
		return {
			data: rows.slice(0, limit).map(decodeArtifactRow),
			next_cursor: nextRowCursor(rows, limit, "_rowid"),
		}
	}

	const listArtifactVersionsV2 = (options: {
		readonly artifact_id: string
		readonly order?: "asc" | "desc"
		readonly after_version?: number
		readonly limit?: number
	}): TenantArtifactVersionPage => {
		const limit = Math.max(1, Math.min(options.limit ?? 50, 200))
		const order = options.order ?? "asc"
		const conditions = ["artifact_id = ?"]
		const params: Array<string | number | null> = [options.artifact_id]
		if (options.after_version !== undefined) {
			conditions.push(order === "desc" ? "version < ?" : "version > ?")
			params.push(options.after_version)
		}
		const dir = order === "desc" ? "DESC" : "ASC"
		const rows = sqlAll(
			sql,
			`SELECT * FROM artifact_versions_v2 WHERE ${conditions.join(" AND ")} ORDER BY version ${dir} LIMIT ?`,
			...params,
			limit + 1,
		)
		const hasMore = rows.length > limit
		const slice = hasMore ? rows.slice(0, limit) : rows
		const last = slice.at(-1)
		return {
			data: slice.map(decodeArtifactVersionRow),
			next_cursor: hasMore && last !== undefined ? String(rowNumber(last, "version")) : null,
		}
	}

	// ─── Memory Stores & Memories ────────────────────────────────────────────

	const getMemoryStoreV2 = (id: string): TenantMemoryStoreRecord | null => {
		const row = sqlOne(sql, "SELECT * FROM memory_stores_v2 WHERE id = ?", id)
		return row === undefined ? null : decodeMemoryStoreRow(row)
	}

	const createMemoryStoreV2 = (input: {
		readonly id: string
		readonly workspace_id: string
		readonly name: string
		readonly description: string
		readonly metadata_json: string
		readonly lineage_id?: string
		readonly idempotency_key_hash?: string
		readonly idempotency_fingerprint?: string
		readonly now_ms?: number
	}): TenantMemoryStoreCreateResult =>
		sql.transaction(() => {
			if (isErasing(input.workspace_id)) {
				return { status: "erasing" as const }
			}
			const ts = input.now_ms ?? now()
			const scope = `memory_store:create:${input.workspace_id}`
			const idem = checkIdempotency(
				scope,
				input.idempotency_key_hash,
				input.idempotency_fingerprint,
			)
			if (idem.state === "conflict") {
				return { status: "conflict" as const }
			}
			if (idem.state === "match") {
				const found = getMemoryStoreV2(idem.resourceId)
				if (found !== null) {
					return { status: "reused" as const, store: found }
				}
			}
			const existing = getMemoryStoreV2(input.id)
			if (existing !== null) {
				return { status: "already_exists" as const }
			}
			sql.exec(
				"INSERT INTO memory_stores_v2 (id, workspace_id, status, name, name_search, description, metadata_json, configuration_version, memory_count, layout_version, lineage_id, created_at, updated_at, archived_at) VALUES (?, ?, 'active', ?, ?, ?, ?, 0, 0, 0, ?, ?, ?, NULL)",
				input.id,
				input.workspace_id,
				input.name,
				normalizeSearch(input.name),
				input.description,
				input.metadata_json,
				input.lineage_id ?? `mem:${input.id}`,
				ts,
				ts,
			)
			saveIdempotency(
				scope,
				input.idempotency_key_hash,
				input.idempotency_fingerprint,
				input.id,
				ts,
			)
			const created = getMemoryStoreV2(input.id)
			if (created === null) {
				throw new Error(`Failed to read created memory store ${input.id}`)
			}
			return { status: "created" as const, store: created }
		})

	const findLiveAutomationWithStore = (id: string) =>
		findLiveAutomationUsing("memory_store", id) ?? findLiveAutomationUsing("memory_store_read", id)

	const updateMemoryStoreV2 = (input: {
		readonly id: string
		readonly expected_configuration_version?: number
		readonly name?: string
		readonly description?: string
		readonly metadata_json?: string
		readonly now_ms?: number
	}): TenantMemoryStoreMutationResult =>
		sql.transaction(() => {
			const existing = getMemoryStoreV2(input.id)
			if (existing === null || existing.status === "deleted") {
				return { status: "not_found" as const }
			}
			if (existing.status === "archived") {
				return { status: "archived" as const }
			}
			if (
				input.expected_configuration_version !== undefined &&
				existing.configuration_version !== input.expected_configuration_version
			) {
				return { status: "configuration_conflict" as const }
			}
			const ts = input.now_ms ?? now()
			const nextName = input.name ?? existing.name
			const nextDesc = input.description ?? existing.description
			const nextMeta = input.metadata_json ?? existing.metadata_json
			sql.exec(
				"UPDATE memory_stores_v2 SET name = ?, name_search = ?, description = ?, metadata_json = ?, configuration_version = configuration_version + 1, updated_at = ? WHERE id = ?",
				nextName,
				normalizeSearch(nextName),
				nextDesc,
				nextMeta,
				ts,
				input.id,
			)
			const updated = getMemoryStoreV2(input.id)
			if (updated === null) {
				throw new Error(`Failed to read updated memory store ${input.id}`)
			}
			return { status: "ok" as const, store: updated }
		})

	/** With `for_deletion`, an Automation that only reads the store keeps it too. */
	const archiveMemoryStoreV2 = (input: {
		readonly id: string
		readonly expected_configuration_version?: number
		readonly for_deletion?: boolean
		readonly now_ms?: number
	}): TenantMemoryStoreArchival =>
		sql.transaction(() => {
			const existing = getMemoryStoreV2(input.id)
			if (existing === null || existing.status === "deleted") {
				return { status: "not_found" as const }
			}
			if (
				input.expected_configuration_version !== undefined &&
				existing.configuration_version !== input.expected_configuration_version
			) {
				return { status: "configuration_conflict" as const }
			}
			const inUse =
				input.for_deletion === true
					? findLiveAutomationWithStore(input.id)
					: existing.status === "archived"
						? undefined
						: findLiveAutomationUsing("memory_store", input.id)
			if (inUse !== undefined) {
				return inUse
			}
			if (existing.status === "archived") {
				return { status: "ok" as const, store: existing }
			}
			const ts = input.now_ms ?? now()
			sql.exec(
				"UPDATE memory_stores_v2 SET status = 'archived', archived_at = ?, updated_at = ? WHERE id = ?",
				ts,
				ts,
				input.id,
			)
			const updated = getMemoryStoreV2(input.id)
			if (updated === null) {
				throw new Error(`Failed to read archived memory store ${input.id}`)
			}
			return { status: "ok" as const, store: updated }
		})

	const deleteMemoryStoreV2 = (id: string, nowMs?: number): TenantMemoryStoreRecord | null =>
		sql.transaction(() => {
			const existing = getMemoryStoreV2(id)
			if (existing === null) {
				return null
			}
			const ts = nowMs ?? now()
			sql.exec(
				"UPDATE memory_stores_v2 SET status = 'deleted', memory_count = 0, updated_at = ? WHERE id = ?",
				ts,
				id,
			)
			sql.exec("DELETE FROM memories_v2 WHERE memory_store_id = ?", id)
			sql.exec("DELETE FROM memory_consolidation_marks WHERE memory_store_id = ?", id)
			return getMemoryStoreV2(id)
		})

	/**
	 * Deletes a page of a workspace's memory stores and returns them, those deleted before included:
	 * their saved versions may still have to be erased.
	 */
	const deleteMemoryStorePage = (
		workspaceId: string,
		after: { readonly id: string; readonly created_at: number } | null,
		limit: number,
		nowMs?: number,
	): ReadonlyArray<TenantMemoryStoreRecord> => {
		const page = sqlAll(
			sql,
			"SELECT * FROM memory_stores_v2 WHERE workspace_id = ? AND (created_at, id) > (?, ?) ORDER BY created_at, id LIMIT ?",
			workspaceId,
			after?.created_at ?? -1,
			after?.id ?? "",
			limit,
		).map(decodeMemoryStoreRow)
		for (const store of page) {
			deleteMemoryStoreV2(store.id, nowMs)
		}
		return page
	}

	const listMemoryStoresV2 = (options: {
		readonly workspace_id: string
		readonly include_archived?: boolean
		readonly name_contains?: string
		readonly created_from?: number
		readonly created_through?: number
		readonly order?: "asc" | "desc"
		readonly cursor?: string
		readonly limit?: number
	}): TenantMemoryStorePage => {
		const limit = Math.max(1, Math.min(options.limit ?? 50, 200))
		const order = options.order ?? "asc"
		const conditions = ["workspace_id = ?", "status != 'deleted'"]
		const params: Array<string | number | null> = [options.workspace_id]
		if (options.include_archived !== true) {
			conditions.push("status = 'active'")
		}
		if (options.name_contains !== undefined && options.name_contains !== "") {
			conditions.push(containsText("name_search"))
			params.push(normalizeSearch(options.name_contains))
		}
		addPageConditions(conditions, params, options, order)
		const dir = order === "desc" ? "DESC" : "ASC"
		const rows = sqlAll(
			sql,
			`SELECT rowid AS _rowid, * FROM memory_stores_v2 WHERE ${conditions.join(" AND ")} ORDER BY created_at ${dir}, rowid ${dir} LIMIT ?`,
			...params,
			limit + 1,
		)
		return {
			data: rows.slice(0, limit).map(decodeMemoryStoreRow),
			next_cursor: nextRowCursor(rows, limit, "_rowid"),
		}
	}

	const getMemoryV2 = (storeId: string, memoryId: string): TenantMemoryRecord | null => {
		const row = sqlOne(
			sql,
			"SELECT * FROM memories_v2 WHERE id = ? AND memory_store_id = ? AND status = 'present'",
			memoryId,
			storeId,
		)
		return row === undefined ? null : decodeMemoryRow(row)
	}

	const getMemoryByPathV2 = (
		storeId: string,
		path: string,
		includeDeleted?: true,
	): TenantMemoryRecord | null => {
		const row = sqlOne(
			sql,
			"SELECT * FROM memories_v2 WHERE memory_store_id = ? AND path = ? AND (status = 'present' OR ? = 1)",
			storeId,
			path,
			includeDeleted === true ? 1 : 0,
		)
		return row === undefined ? null : decodeMemoryRow(row)
	}

	const writeMemoryRows = (input: TenantMemoryWriteInput): TenantMemoryWriteResult => {
		const store = getMemoryStoreV2(input.memory_store_id)
		if (store === null || store.status === "deleted") {
			return { status: "store_not_found" as const }
		}
		if (store.status === "archived" && input.redaction !== true) {
			return { status: "store_archived" as const }
		}
		const existingRow = sqlOne(
			sql,
			"SELECT * FROM memories_v2 WHERE memory_store_id = ? AND path = ?",
			input.memory_store_id,
			input.path,
		)
		const existing = existingRow === undefined ? null : decodeMemoryRow(existingRow)
		const isPresent = existing !== null && existing.status === "present"
		if (input.precondition.type === "if_not_exists" && isPresent) {
			return { status: "precondition_failed" as const }
		}
		if (
			input.precondition.type === "content_sha256" &&
			(!isPresent || existing.content_sha256 !== input.precondition.content_sha256)
		) {
			return { status: "precondition_failed" as const }
		}
		if (!isPresent) {
			if (store.memory_count >= input.max_memories) {
				return { status: "limit_reached" as const }
			}
			const livePaths = sqlAll(
				sql,
				"SELECT path FROM memories_v2 WHERE memory_store_id = ? AND status = 'present'",
				input.memory_store_id,
			)
			for (const row of livePaths) {
				const other = rowString(row, "path")
				if (holdsOrIsHeldBy(other, input.path)) {
					return { status: "path_conflict" as const, conflicts_with: other }
				}
			}
		}
		const ts = input.now_ms ?? now()
		const nextVersion = (existing?.version ?? 0) + 1
		const createdAt = isPresent && existing !== null ? existing.created_at : ts
		if (existing === null) {
			sql.exec(
				"INSERT INTO memories_v2 (id, workspace_id, memory_store_id, path, status, content, content_sha256, content_size_bytes, version, commit_id, session_id, created_at, updated_at) VALUES (?, ?, ?, ?, 'present', ?, ?, ?, ?, ?, ?, ?, ?)",
				input.id,
				input.workspace_id,
				input.memory_store_id,
				input.path,
				input.content,
				input.content_sha256,
				input.content_size_bytes,
				nextVersion,
				input.commit_id ?? null,
				input.session_id ?? null,
				createdAt,
				ts,
			)
		} else {
			sql.exec(
				"UPDATE memories_v2 SET id = ?, status = 'present', content = ?, content_sha256 = ?, content_size_bytes = ?, version = ?, commit_id = ?, session_id = ?, created_at = ?, updated_at = ? WHERE memory_store_id = ? AND path = ?",
				input.id,
				input.content,
				input.content_sha256,
				input.content_size_bytes,
				nextVersion,
				input.commit_id ?? null,
				input.session_id ?? null,
				createdAt,
				ts,
				input.memory_store_id,
				input.path,
			)
		}
		if (!isPresent) {
			sql.exec(
				"UPDATE memory_stores_v2 SET memory_count = memory_count + 1, layout_version = layout_version + 1, updated_at = ? WHERE id = ?",
				ts,
				input.memory_store_id,
			)
		}
		const written = getMemoryByPathV2(input.memory_store_id, input.path)
		if (written === null) {
			throw new Error(`Failed to read written memory ${input.path}`)
		}
		return { status: "written" as const, memory: written, created: !isPresent }
	}

	const writeMemoryV2 = (input: TenantMemoryWriteInput): TenantMemoryWriteResult =>
		sql.transaction(() => writeMemoryRows(input))

	const consolidationSources = (input: {
		readonly workspace_id: string
		readonly agent_id: string
		readonly memory_store_id: string
		readonly path: string
		readonly after_session_id?: string
		readonly limit: number
	}): ReadonlyArray<TenantConsolidationSource> => {
		const cursor =
			input.after_session_id === undefined
				? undefined
				: sqlOne(
						sql,
						"SELECT created_at,id FROM listing WHERE kind = 'session' AND id = ? AND workspace_id = ? AND agent_id = ?",
						input.after_session_id,
						input.workspace_id,
						input.agent_id,
					)
		return sqlAll(
			sql,
			`SELECT l.id AS session_id, l.session_status_seq AS status_seq, COALESCE(m.event_seq, 0) AS after_seq FROM listing l LEFT JOIN memory_consolidation_marks m ON m.memory_store_id = ? AND m.path = ? AND m.session_id = l.id WHERE l.kind = 'session' AND l.status <= 1 AND l.agent_id = ? AND l.workspace_id = ? AND l.session_status IN ('idle', 'terminated') AND l.session_status_seq > COALESCE(m.status_seq, 0) ${cursor === undefined ? "" : "AND (l.created_at,l.id) > (?,?)"} ORDER BY l.created_at, l.id LIMIT ?`,
			input.memory_store_id,
			input.path,
			input.agent_id,
			input.workspace_id,
			...(cursor === undefined ? [] : [rowNumber(cursor, "created_at"), rowString(cursor, "id")]),
			input.limit,
		).map((row) => ({
			session_id: rowString(row, "session_id"),
			status_seq: rowNumber(row, "status_seq"),
			after_seq: rowNumber(row, "after_seq"),
		}))
	}

	const commitConsolidation = (input: {
		readonly memory_store_id: string
		readonly path: string
		readonly write: TenantMemoryWriteInput | null
		readonly marks: ReadonlyArray<TenantConsolidationMark>
	}): TenantMemoryWriteResult | { readonly status: "marked" } =>
		sql.transaction(() => {
			const written = input.write === null ? null : writeMemoryRows(input.write)
			if (written !== null && written.status !== "written") {
				return written
			}
			for (const mark of input.marks) {
				sql.exec(
					"INSERT INTO memory_consolidation_marks (memory_store_id, path, session_id, event_seq, status_seq) VALUES (?, ?, ?, ?, ?) ON CONFLICT (memory_store_id, path, session_id) DO UPDATE SET event_seq = MAX(event_seq, excluded.event_seq), status_seq = MAX(status_seq, excluded.status_seq)",
					input.memory_store_id,
					input.path,
					mark.session_id,
					mark.event_seq,
					mark.status_seq,
				)
			}
			return written ?? { status: "marked" as const }
		})

	const deleteMemoryV2 = (input: {
		readonly memory_store_id: string
		readonly path?: string
		readonly id?: string
		readonly expected_content_sha256?: string
		readonly now_ms?: number
	}): TenantMemoryDeleteResult =>
		sql.transaction(() => {
			const store = getMemoryStoreV2(input.memory_store_id)
			if (store === null || store.status === "deleted") {
				return { status: "store_not_found" as const }
			}
			if (store.status === "archived") {
				return { status: "store_archived" as const }
			}
			const existing =
				input.path !== undefined
					? getMemoryByPathV2(input.memory_store_id, input.path)
					: input.id !== undefined
						? getMemoryV2(input.memory_store_id, input.id)
						: null
			if (existing === null) {
				return { status: "not_found" as const }
			}
			if (
				input.expected_content_sha256 !== undefined &&
				existing.content_sha256 !== input.expected_content_sha256
			) {
				return { status: "precondition_failed" as const }
			}
			const ts = input.now_ms ?? now()
			const nextVersion = existing.version + 1
			sql.exec(
				"UPDATE memories_v2 SET status = 'deleted', content = '', content_sha256 = '', content_size_bytes = 0, version = ?, updated_at = ? WHERE id = ?",
				nextVersion,
				ts,
				existing.id,
			)
			sql.exec(
				"UPDATE memory_stores_v2 SET memory_count = MAX(0, memory_count - 1), layout_version = layout_version + 1, updated_at = ? WHERE id = ?",
				ts,
				input.memory_store_id,
			)
			return {
				status: "deleted" as const,
				memory: { ...existing, status: "deleted", version: nextVersion, updated_at: ts },
			}
		})

	// One page of a store's index, in path order: a page's rows are read and no more, with no content.
	const pageMemoryIndex = (options: {
		readonly memory_store_id: string
		readonly path_prefix: string
		readonly direct_children_only: boolean
		readonly after_path: string
		readonly limit: number
	}): TenantMemoryIndexPage => {
		const limit = Math.max(1, Math.min(options.limit, 1000))
		const conditions = ["memory_store_id = ?", "status = 'present'", "path > ?"]
		const params: Array<string | number> = [options.memory_store_id, options.after_path]
		if (options.path_prefix !== "") {
			conditions.push("instr(path, ?) = 1")
			params.push(options.path_prefix)
		}
		if (options.direct_children_only) {
			conditions.push("instr(substr(path, length(?) + 1), '/') = 0")
			params.push(options.path_prefix)
		}
		const rows = sqlAll(
			sql,
			`SELECT id, path, content_sha256, content_size_bytes, created_at, updated_at FROM memories_v2
			 WHERE ${conditions.join(" AND ")} ORDER BY path ASC LIMIT ?`,
			...params,
			limit + 1,
		)
		return {
			data: rows.slice(0, limit).map((row) => ({
				id: rowString(row, "id"),
				path: rowString(row, "path"),
				content_sha256: rowString(row, "content_sha256"),
				content_size_bytes: rowNumber(row, "content_size_bytes"),
				created_at: rowNumber(row, "created_at"),
				updated_at: rowNumber(row, "updated_at"),
			})),
			has_more: rows.length > limit,
		}
	}

	const claimAutomationResourceRefs = (input: {
		readonly automation_id: string
		readonly workspace_id: string
		readonly creating?: { readonly parent_session_id: string | null }
		readonly agent_ids: ReadonlyArray<string>
		readonly environment_ids: ReadonlyArray<string>
		readonly agent_versions?: ReadonlyArray<string>
		readonly artifact_ids?: ReadonlyArray<string>
		/** Agents, Environments and artifacts the saved Automation names already, so their state is not checked again. */
		readonly saved?: ReadonlyArray<string>
		readonly memory_stores?: ReadonlyArray<AutomationMemoryStoreRef>
		readonly epoch?: number
		readonly reserve?: boolean
		readonly allow_archived?: boolean
	}): TenantAutomationResourceClaimResult =>
		sql.transaction(() => {
			if (
				input.epoch !== undefined &&
				!sqlOne(
					sql,
					"SELECT 1 FROM listing WHERE kind='automation' AND id=? AND workspace_id=? AND platform_epoch=? AND status=0",
					input.automation_id,
					input.workspace_id,
					input.epoch,
				)
			) {
				return { status: "stale" } as const
			}
			const slots: Array<readonly ["workspace_slot" | "session_slot", string]> = []
			if (input.creating) {
				// UNION counts a create once while its listing and pending claim overlap.
				const full = (session: string | null, limit: number) =>
					sqlOne(
						sql,
						`SELECT id FROM listing
             WHERE kind = 'automation' AND workspace_id = ? AND status = 0
               AND id <> ? AND (? IS NULL OR file_session_id = ?)
             UNION
             SELECT automation_id FROM automation_resource_refs
             WHERE resource_kind = ? AND resource_id = ? AND automation_id <> ?
             LIMIT 1 OFFSET ?`,
						input.workspace_id,
						input.automation_id,
						session,
						session,
						session === null ? "workspace_slot" : "session_slot",
						session ?? input.workspace_id,
						input.automation_id,
						limit - 1,
					)
				const session = input.creating.parent_session_id
				if (session !== null) {
					if (full(session, MAX_SESSION_AUTOMATIONS)) {
						return {
							status: "at_capacity",
							scope: "session",
							limit: MAX_SESSION_AUTOMATIONS,
						} as const
					}
					slots.push(["session_slot", session])
				}
				if (full(null, MAX_LIVE_AUTOMATIONS)) {
					return { status: "at_capacity", scope: "workspace", limit: MAX_LIVE_AUTOMATIONS } as const
				}
				slots.push(["workspace_slot", input.workspace_id])
			}
			const agentIds = Array.from(new Set(input.agent_ids.filter((id) => id !== "")))
			const envIds = Array.from(new Set(input.environment_ids.filter((id) => id !== "")))
			const saved = new Set(input.saved)
			for (const agentId of agentIds) {
				if (saved.has(agentId)) {
					continue
				}
				const agent = getAgentV2(agentId)
				if (agent === null || agent.workspace_id !== input.workspace_id) {
					return { status: "agent_not_found" as const, id: agentId }
				}
				if (input.allow_archived !== true && agent.status === "archived") {
					return { status: "agent_archived" as const, id: agentId }
				}
			}
			for (const envId of envIds) {
				if (saved.has(envId)) {
					continue
				}
				const env = getEnvironmentV2(envId)
				if (env === null || env.workspace_id !== input.workspace_id || env.status === "deleted") {
					return { status: "environment_not_found" as const, id: envId }
				}
				if (input.allow_archived !== true && env.status === "archived") {
					return { status: "environment_archived" as const, id: envId }
				}
			}
			for (const id of input.artifact_ids ?? []) {
				const artifact = saved.has(id) ? undefined : getArtifactV2(id)
				if (
					artifact !== undefined &&
					(artifact?.workspace_id !== input.workspace_id || artifact.status !== "active")
				) {
					return { status: "artifact_not_found" as const, id }
				}
			}
			for (const { id, read_only, saved } of input.memory_stores ?? []) {
				if (saved) {
					continue
				}
				const store = getMemoryStoreV2(id)
				if (
					store === null ||
					store.workspace_id !== input.workspace_id ||
					store.status === "deleted"
				) {
					return { status: "memory_store_not_found" as const, id }
				}
				if (!read_only && store.status === "archived") {
					return { status: "memory_store_archived" as const, id }
				}
			}
			if (!input.reserve) {
				sql.exec(
					"DELETE FROM automation_resource_refs WHERE automation_id = ?",
					input.automation_id,
				)
			}
			for (const [kind, id] of [
				...slots,
				...agentIds.map((id) => ["agent", id] as const),
				...envIds.map((id) => ["environment", id] as const),
				...(input.agent_versions ?? []).map((id) => ["agent_version", id] as const),
				...(input.artifact_ids ?? []).map((id) => ["artifact", id] as const),
				...(input.memory_stores ?? []).map(
					({ id, read_only }) => [read_only ? "memory_store_read" : "memory_store", id] as const,
				),
			]) {
				sql.exec(
					"INSERT OR IGNORE INTO automation_resource_refs (automation_id, resource_kind, resource_id) VALUES (?, ?, ?)",
					input.automation_id,
					kind,
					id,
				)
			}
			return { status: "ok" as const }
		})

	const clearAutomationResourceRefs = (automationId: string): void => {
		sql.exec(
			"UPDATE listing SET platform_epoch=platform_epoch+1 WHERE kind='automation' AND id=?",
			automationId,
		)
		sql.exec("DELETE FROM automation_resource_refs WHERE automation_id = ?", automationId)
	}

	return {
		isErasing,
		// Directories
		registerFileDirectory: (fileId: string, workspaceId: string) =>
			registerDirectory("file_directory", "file_id", fileId, workspaceId),
		lookupFileWorkspace: (fileId: string) => lookupDirectory("file_directory", "file_id", fileId),
		registerEnvironmentDirectory: (environmentId: string, workspaceId: string) =>
			registerDirectory("environment_directory", "environment_id", environmentId, workspaceId),
		lookupEnvironmentWorkspace: (environmentId: string) =>
			lookupDirectory("environment_directory", "environment_id", environmentId),
		registerAgentDirectory: (agentId: string, workspaceId: string) =>
			registerDirectory("agent_directory", "agent_id", agentId, workspaceId),
		lookupAgentWorkspace: (agentId: string) =>
			lookupDirectory("agent_directory", "agent_id", agentId),
		registerArtifactDirectory: (artifactId: string, workspaceId: string) =>
			registerDirectory("artifact_directory", "artifact_id", artifactId, workspaceId),
		lookupArtifactWorkspace: (artifactId: string) =>
			lookupDirectory("artifact_directory", "artifact_id", artifactId),
		registerMemoryStoreDirectory: (storeId: string, workspaceId: string) =>
			registerDirectory("memory_store_directory", "memory_store_id", storeId, workspaceId),
		lookupMemoryStoreWorkspace: (storeId: string) =>
			lookupDirectory("memory_store_directory", "memory_store_id", storeId),
		deleteMemoryStoreDirectory: (storeId: string) =>
			deleteDirectory("memory_store_directory", "memory_store_id", storeId),
		registerSessionDirectory,
		listCustodyHolders,
		lookupSessionDirectory,
		deleteSessionDirectory,
		registerAutomationDirectory: (automationId: string, workspaceId: string) =>
			registerDirectory("automation_directory", "automation_id", automationId, workspaceId),
		lookupAutomationWorkspace: (automationId: string) =>
			lookupDirectory("automation_directory", "automation_id", automationId),
		deleteAutomationDirectory: (automationId: string) =>
			deleteDirectory("automation_directory", "automation_id", automationId),
		// Files
		getFile,
		getFiles,
		reserveFile,
		expireFileReservation,
		confirmResourceEvent,
		createFile,
		deleteFile,
		keepFile,
		keepSessionImages,
		deleteSessionImages,
		confirmBytePurge,
		ownedBytePurge,
		beginRecordErasure,
		eraseWorkspaceBytePage,
		listFiles,
		expireFile,
		queueOverdueFiles,
		// Environments
		getEnvironmentV2,
		createEnvironmentV2,
		updateEnvironmentV2,
		setEnvironmentRunnerKey,
		archiveEnvironmentV2,
		deleteEnvironmentV2,
		listEnvironmentsV2,
		pageEnvironmentIds,
		// Agents
		getAgentV2,
		getAgentVersionV2,
		createAgentV2,
		updateAgentV2,
		setAgentDraftV2,
		archiveAgentV2,
		listAgentsV2,
		listAgentVersionsV2,
		// Artifacts
		getArtifactV2,
		getArtifactVersionV2,
		reserveArtifactV2,
		expireArtifactReservationV2,
		createArtifactV2,
		addArtifactVersionV2,
		deleteArtifactV2,
		skillUsers,
		deleteUnusedArtifact,
		deleteUnusedArtifactIfVersion,
		listArtifactsV2,
		listArtifactVersionsV2,
		// Memory Stores & Memories
		getMemoryStoreV2,
		createMemoryStoreV2,
		updateMemoryStoreV2,
		archiveMemoryStoreV2,
		deleteMemoryStoreV2,
		deleteMemoryStorePage,
		listMemoryStoresV2,
		getMemoryV2,
		getMemoryByPathV2,
		writeMemoryV2,
		consolidationSources,
		commitConsolidation,
		deleteMemoryV2,
		pageMemoryIndex,
		// Automation resource references
		claimAutomationResourceRefs,
		clearAutomationResourceRefs,
	}
}
