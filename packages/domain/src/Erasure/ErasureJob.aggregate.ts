import * as Domain from "@alchemy.run/domain"
import { versionedSnapshot } from "@checkfu/snapshots/VersionedSnapshot"
import { NonNegativeInt } from "@checkfu/sdk/Schemas"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { StoredWorkspaceId } from "../Workspaces/WorkspaceTypes.ts"
import { ErasureJobId } from "./ErasureJob.id.ts"

export const ErasureScopeKind = Schema.Literals(["session", "workspace"])
export type ErasureScopeKind = typeof ErasureScopeKind.Type

export const ErasureJobStatus = Schema.Literals([
	"",
	"pending",
	"fencing",
	"purging_objects",
	"purging_storage",
	"purging_index",
	"completed",
	"blocked",
])
export type ErasureJobStatus = typeof ErasureJobStatus.Type

export const ErasureStage = Schema.Literals([
	"fencing",
	"purging_objects",
	"purging_storage",
	"purging_index",
])
export type ErasureStage = typeof ErasureStage.Type

export const OptionalTargetSessionId = Schema.String.check(Schema.isMaxLength(128))
export const BlockedReasonText = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512))

export class ErasureJobAlreadyExists extends Domain.Rejection(
	"ErasureJobAlreadyExists",
	{ erasure_job_id: ErasureJobId },
	{ httpApiStatus: 409, description: "An erasure job with this id already exists." },
) {}

export class ErasureJobNotFound extends Domain.Rejection(
	"ErasureJobNotFound",
	{ erasure_job_id: ErasureJobId },
	{ httpApiStatus: 404, description: "Erasure job not found." },
) {}

export class InvalidErasureScope extends Domain.Rejection(
	"InvalidErasureScope",
	{ reason: Schema.String },
	{ httpApiStatus: 400, description: "Invalid erasure scope." },
) {}

export class ErasureJobNotRetryable extends Domain.Rejection(
	"ErasureJobNotRetryable",
	{ erasure_job_id: ErasureJobId },
	{ httpApiStatus: 409, description: "Only blocked erasure jobs can be retried." },
) {}

export class ErasureJobCompletedRejection extends Domain.Rejection(
	"ErasureJobCompleted",
	{ erasure_job_id: ErasureJobId },
	{ httpApiStatus: 409, description: "Erasure job has already completed." },
) {}

export class ErasureJobOpened extends Domain.Event("erasure_job.opened", {
	workspace_id: StoredWorkspaceId,
	scope_kind: ErasureScopeKind,
	target_session_id: OptionalTargetSessionId,
}) {}

export class ErasureStageAdvanced extends Domain.Event("erasure_job.stage_advanced", {
	stage: ErasureStage,
	objects_purged: NonNegativeInt,
	storage_purged: NonNegativeInt,
	index_purged: NonNegativeInt,
}) {}

export class ErasureJobBlocked extends Domain.Event("erasure_job.blocked", {
	reason: BlockedReasonText,
}) {}

export class ErasureJobRetried extends Domain.Event("erasure_job.retried", {}) {}

export class ErasureJobFinished extends Domain.Event("erasure_job.completed", {
	objects_purged: NonNegativeInt,
	storage_purged: NonNegativeInt,
	index_purged: NonNegativeInt,
}) {}

export class OpenErasureJob extends Domain.Command("OpenErasureJob", {
	input: {
		erasure_job_id: ErasureJobId,
		workspace_id: StoredWorkspaceId,
		scope_kind: ErasureScopeKind,
		target_session_id: OptionalTargetSessionId,
	},
	events: [ErasureJobOpened],
	rejects: [ErasureJobAlreadyExists, InvalidErasureScope],
}) {}

export class AdvanceErasureStage extends Domain.Command("AdvanceErasureStage", {
	input: {
		erasure_job_id: ErasureJobId,
		stage: ErasureStage,
		objects_purged: NonNegativeInt,
		storage_purged: NonNegativeInt,
		index_purged: NonNegativeInt,
	},
	events: [ErasureStageAdvanced],
	rejects: [ErasureJobNotFound, ErasureJobCompletedRejection],
}) {}

export class MarkErasureBlocked extends Domain.Command("MarkErasureBlocked", {
	input: {
		erasure_job_id: ErasureJobId,
		reason: BlockedReasonText,
	},
	events: [ErasureJobBlocked],
	rejects: [ErasureJobNotFound, ErasureJobCompletedRejection],
}) {}

export class RetryErasureJob extends Domain.Command("RetryErasureJob", {
	input: {
		erasure_job_id: ErasureJobId,
		workspace_id: StoredWorkspaceId,
	},
	events: [ErasureJobRetried],
	rejects: [ErasureJobNotFound, ErasureJobNotRetryable],
}) {}

export class CompleteErasureJob extends Domain.Command("CompleteErasureJob", {
	input: {
		erasure_job_id: ErasureJobId,
		objects_purged: NonNegativeInt,
		storage_purged: NonNegativeInt,
		index_purged: NonNegativeInt,
	},
	events: [ErasureJobFinished],
	rejects: [ErasureJobNotFound],
}) {}

export const ErasureJobState = Schema.Struct({
	status: ErasureJobStatus,
	workspace_id: Schema.String,
	scope_kind: ErasureScopeKind,
	target_session_id: Schema.String,
	objects_purged: NonNegativeInt,
	storage_purged: NonNegativeInt,
	index_purged: NonNegativeInt,
	blocked_reason: Schema.String,
	attempts: NonNegativeInt,
	created_at: NonNegativeInt,
	updated_at: NonNegativeInt,
	completed_at: NonNegativeInt,
})
export type ErasureJobState = typeof ErasureJobState.Type

export const ErasureJobSnapshot = versionedSnapshot({
	current: 1,
	schema: ErasureJobState,
})

const validErasureScope = (scopeKind: ErasureScopeKind, targetSessionId: string): boolean =>
	[
		[scopeKind === "session", targetSessionId !== ""].every((ok) => ok),
		[scopeKind === "workspace", targetSessionId === ""].every((ok) => ok),
	].some((ok) => ok)

export class ErasureJob extends Domain.Aggregate("ErasureJob", {
	id: ErasureJobId,
	state: ErasureJobSnapshot,
	initial: {
		status: "",
		workspace_id: "",
		scope_kind: "session",
		target_session_id: "",
		objects_purged: 0,
		storage_purged: 0,
		index_purged: 0,
		blocked_reason: "",
		attempts: 0,
		created_at: 0,
		updated_at: 0,
		completed_at: 0,
	},
	commands: [
		OpenErasureJob,
		AdvanceErasureStage,
		MarkErasureBlocked,
		RetryErasureJob,
		CompleteErasureJob,
	],
	events: [
		ErasureJobOpened,
		ErasureStageAdvanced,
		ErasureJobBlocked,
		ErasureJobRetried,
		ErasureJobFinished,
	],
	keyOf: (cmd) => cmd.erasure_job_id,
	invariants: {
		StatusIsKnown: (s) =>
			[
				s.status === "",
				s.status === "pending",
				s.status === "fencing",
				s.status === "purging_objects",
				s.status === "purging_storage",
				s.status === "purging_index",
				s.status === "completed",
				s.status === "blocked",
			].some((ok) => ok),
		UncreatedIsEmpty: (s) =>
			[
				s.status !== "",
				[
					s.workspace_id === "",
					s.target_session_id === "",
					s.objects_purged === 0,
					s.storage_purged === 0,
					s.index_purged === 0,
					s.blocked_reason === "",
					s.attempts === 0,
					s.completed_at === 0,
				].every((ok) => ok),
			].some((ok) => ok),
		CreatedHasValidScope: (s) =>
			[
				s.status === "",
				[
					s.workspace_id !== "",
					s.attempts >= 1,
					validErasureScope(s.scope_kind, s.target_session_id),
				].every((ok) => ok),
			].some((ok) => ok),
		BlockedCarriesReason: (s) =>
			[
				[s.status === "blocked", s.blocked_reason !== ""].every((ok) => ok),
				[s.status !== "blocked", s.blocked_reason === ""].every((ok) => ok),
			].some((ok) => ok),
		OnlyCompletedHasCompletedAt: (s) =>
			[s.status === "completed", s.completed_at === 0].some((ok) => ok),
	},
	transitions: {
		WorkspaceImmutable: ({ before, after }) =>
			[before.status === "", after.workspace_id === before.workspace_id].some((ok) => ok),
		CompletedNeverReverts: ({ before, after }) =>
			[before.status !== "completed", after.status === "completed"].some((ok) => ok),
		CountsNeverDecrease: ({ before, after }) =>
			[
				after.objects_purged >= before.objects_purged,
				after.storage_purged >= before.storage_purged,
				after.index_purged >= before.index_purged,
				after.attempts >= before.attempts,
			].every((ok) => ok),
	},
	decide: {
		OpenErasureJob: Effect.fn(function* (state, cmd) {
			if (state.status !== "") {
				return yield* new ErasureJobAlreadyExists({ erasure_job_id: cmd.erasure_job_id })
			}
			if (!validErasureScope(cmd.scope_kind, cmd.target_session_id)) {
				return yield* new InvalidErasureScope({
					reason:
						"target_session_id is required for session erasure and must be empty for workspace erasure.",
				})
			}
			return [
				new ErasureJobOpened({
					workspace_id: cmd.workspace_id,
					scope_kind: cmd.scope_kind,
					target_session_id: cmd.target_session_id,
				}),
			]
		}),
		AdvanceErasureStage: Effect.fn(function* (state, cmd) {
			if (state.status === "") {
				return yield* new ErasureJobNotFound({ erasure_job_id: cmd.erasure_job_id })
			}
			if (state.status === "completed") {
				return yield* new ErasureJobCompletedRejection({ erasure_job_id: cmd.erasure_job_id })
			}
			return [
				new ErasureStageAdvanced({
					stage: cmd.stage,
					objects_purged:
						cmd.objects_purged > state.objects_purged ? cmd.objects_purged : state.objects_purged,
					storage_purged:
						cmd.storage_purged > state.storage_purged ? cmd.storage_purged : state.storage_purged,
					index_purged:
						cmd.index_purged > state.index_purged ? cmd.index_purged : state.index_purged,
				}),
			]
		}),
		MarkErasureBlocked: Effect.fn(function* (state, cmd) {
			if (state.status === "") {
				return yield* new ErasureJobNotFound({ erasure_job_id: cmd.erasure_job_id })
			}
			if (state.status === "completed") {
				return yield* new ErasureJobCompletedRejection({ erasure_job_id: cmd.erasure_job_id })
			}
			return [new ErasureJobBlocked({ reason: cmd.reason })]
		}),
		RetryErasureJob: Effect.fn(function* (state, cmd) {
			if (state.status === "" || state.workspace_id !== cmd.workspace_id) {
				return yield* new ErasureJobNotFound({ erasure_job_id: cmd.erasure_job_id })
			}
			if (state.status !== "blocked") {
				return yield* new ErasureJobNotRetryable({ erasure_job_id: cmd.erasure_job_id })
			}
			return [new ErasureJobRetried({})]
		}),
		CompleteErasureJob: Effect.fn(function* (state, cmd) {
			if (state.status === "") {
				return yield* new ErasureJobNotFound({ erasure_job_id: cmd.erasure_job_id })
			}
			if (state.status === "completed") {
				return []
			}
			return [
				new ErasureJobFinished({
					objects_purged:
						cmd.objects_purged > state.objects_purged ? cmd.objects_purged : state.objects_purged,
					storage_purged:
						cmd.storage_purged > state.storage_purged ? cmd.storage_purged : state.storage_purged,
					index_purged:
						cmd.index_purged > state.index_purged ? cmd.index_purged : state.index_purged,
				}),
			]
		}),
	},
	evolve: {
		"erasure_job.opened": (_state, event, envelope) => {
			const at = DateTime.toEpochMillis(envelope.at)
			return {
				status: "pending" as const,
				workspace_id: event.workspace_id,
				scope_kind: event.scope_kind,
				target_session_id: event.target_session_id,
				objects_purged: 0,
				storage_purged: 0,
				index_purged: 0,
				blocked_reason: "",
				attempts: 1,
				created_at: at,
				updated_at: at,
				completed_at: 0,
			}
		},
		"erasure_job.stage_advanced": (state, event, envelope) => ({
			...state,
			status: event.stage,
			objects_purged: event.objects_purged,
			storage_purged: event.storage_purged,
			index_purged: event.index_purged,
			blocked_reason: "",
			updated_at: DateTime.toEpochMillis(envelope.at),
		}),
		"erasure_job.blocked": (state, event, envelope) => ({
			...state,
			status: "blocked" as const,
			blocked_reason: event.reason,
			updated_at: DateTime.toEpochMillis(envelope.at),
		}),
		"erasure_job.retried": (state, _event, envelope) => ({
			...state,
			status: "pending" as const,
			blocked_reason: "",
			attempts: state.attempts + 1,
			updated_at: DateTime.toEpochMillis(envelope.at),
		}),
		"erasure_job.completed": (state, event, envelope) => {
			const at = DateTime.toEpochMillis(envelope.at)
			return {
				...state,
				status: "completed" as const,
				objects_purged: event.objects_purged,
				storage_purged: event.storage_purged,
				index_purged: event.index_purged,
				blocked_reason: "",
				updated_at: at,
				completed_at: at,
			}
		},
	},
}) {}
