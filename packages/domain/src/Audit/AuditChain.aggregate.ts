import * as Domain from "@alchemy.run/domain"
import { versionedSnapshot } from "@checkfu/snapshots/VersionedSnapshot"
import { NonNegativeInt, PositiveInt } from "@checkfu/sdk/Schemas"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { WorkspaceId } from "../Workspaces/Workspace.id.ts"

export const AuditRecordId = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(128),
).pipe(Schema.brand("AuditRecordId"))
export type AuditRecordId = typeof AuditRecordId.Type

export const AuditAction = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128))
export const AuditResourceId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128))
export const AuditHash = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128))
export const OptionalAuditField = Schema.String.check(Schema.isMaxLength(128))

export class AuditChainConflict extends Domain.Rejection(
	"AuditChainConflict",
	{ workspace_id: WorkspaceId, expected_sequence: NonNegativeInt, actual_sequence: NonNegativeInt },
	{ httpApiStatus: 409, description: "Audit chain head changed concurrently." },
) {}

export class AuditRecordAppended extends Domain.Event("audit_record.appended", {
	record_id: AuditRecordId,
	workspace_id: WorkspaceId,
	sequence: PositiveInt,
	action: AuditAction,
	actor_id: OptionalAuditField,
	resource_id: AuditResourceId,
	detail_json: Schema.String,
	previous_head_hash: Schema.String,
	content_hash: AuditHash,
	head_hash: AuditHash,
	redaction_target_record_id: OptionalAuditField,
	redaction_original_hash: OptionalAuditField,
	redaction_replacement_hash: OptionalAuditField,
}) {}

export class AppendAuditRecord extends Domain.Command("AppendAuditRecord", {
	input: {
		workspace_id: WorkspaceId,
		record_id: AuditRecordId,
		expected_sequence: NonNegativeInt,
		action: AuditAction,
		actor_id: OptionalAuditField,
		resource_id: AuditResourceId,
		detail_json: Schema.String,
		content_hash: AuditHash,
		head_hash: AuditHash,
		redaction_target_record_id: OptionalAuditField,
		redaction_original_hash: OptionalAuditField,
		redaction_replacement_hash: OptionalAuditField,
	},
	events: [AuditRecordAppended],
	rejects: [AuditChainConflict],
	reply: {
		sequence: PositiveInt,
		head_hash: AuditHash,
	},
}) {}

export const AuditChainState = Schema.Struct({
	sequence: NonNegativeInt,
	head_hash: Schema.String,
	last_record_id: Schema.String,
	updated_at: NonNegativeInt,
})
export type AuditChainState = typeof AuditChainState.Type

export const AuditChainSnapshot = versionedSnapshot({
	current: 1,
	schema: AuditChainState,
})

export class AuditChain extends Domain.Aggregate("AuditChain", {
	id: WorkspaceId,
	state: AuditChainSnapshot,
	initial: {
		sequence: 0,
		head_hash: "",
		last_record_id: "",
		updated_at: 0,
	},
	commands: [AppendAuditRecord],
	events: [AuditRecordAppended],
	keyOf: (cmd) => cmd.workspace_id,
	invariants: {
		GenesisIsEmpty: (s) =>
			[
				[s.sequence === 0, s.head_hash === "", s.last_record_id === ""].every((ok) => ok),
				[s.sequence >= 1, s.head_hash !== "", s.last_record_id !== ""].every((ok) => ok),
			].some((ok) => ok),
	},
	transitions: {
		SequenceGrowsByOne: ({ before, after }) =>
			[after.sequence === before.sequence, after.sequence === before.sequence + 1].some((ok) => ok),
		NonEmptyChainNeverResets: ({ before, after }) =>
			[before.sequence === 0, after.sequence >= before.sequence].some((ok) => ok),
		AppendedEventLinksPreviousHead: ({ before, events }) =>
			events.every(
				(e) => e.sequence === before.sequence + 1 && e.previous_head_hash === before.head_hash,
			),
	},
	decide: {
		AppendAuditRecord: Effect.fn(function* (state, cmd) {
			if (cmd.expected_sequence !== state.sequence) {
				return yield* new AuditChainConflict({
					workspace_id: cmd.workspace_id,
					expected_sequence: cmd.expected_sequence,
					actual_sequence: state.sequence,
				})
			}
			return [
				new AuditRecordAppended({
					record_id: cmd.record_id,
					workspace_id: cmd.workspace_id,
					sequence: state.sequence + 1,
					action: cmd.action,
					actor_id: cmd.actor_id,
					resource_id: cmd.resource_id,
					detail_json: cmd.detail_json,
					previous_head_hash: state.head_hash,
					content_hash: cmd.content_hash,
					head_hash: cmd.head_hash,
					redaction_target_record_id: cmd.redaction_target_record_id,
					redaction_original_hash: cmd.redaction_original_hash,
					redaction_replacement_hash: cmd.redaction_replacement_hash,
				}),
			]
		}),
	},
	reply: {
		AppendAuditRecord: (state) => ({
			sequence: state.sequence,
			head_hash: state.head_hash,
		}),
	},
	evolve: {
		"audit_record.appended": (_state, event, envelope) => ({
			sequence: event.sequence,
			head_hash: event.head_hash,
			last_record_id: event.record_id,
			updated_at: DateTime.toEpochMillis(envelope.at),
		}),
	},
}) {}
