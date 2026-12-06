import * as Domain from "@alchemy.run/domain"
import { versionedSnapshot } from "@checkfu/snapshots/VersionedSnapshot"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { NonNegativeInt } from "@checkfu/sdk/Schemas"
import { ApiKeyAlreadyExists } from "./ApiKeyAlreadyExists.rejection.ts"
import { ApiKeyId } from "./ApiKey.id.ts"
import { ApiKeyNotFound } from "./ApiKeyNotFound.rejection.ts"
import { ApiKeyArchived, ArchiveApiKey } from "./ArchiveApiKey.command.ts"
import { ApiKeyCreated, CreateApiKey, OptionalApiKeyWorkspaceId } from "./CreateApiKey.command.ts"

export const ApiKeyState = Schema.Struct({
	status: Schema.Literals(["", "active", "archived"]),
	name: Schema.String,
	hint: Schema.String,
	secret_hash: Schema.String,
	workspace_id: OptionalApiKeyWorkspaceId,
	created_at: NonNegativeInt,
	archived_at: NonNegativeInt,
})
export type ApiKeyState = typeof ApiKeyState.Type

export const ApiKeyStateSnapshot = versionedSnapshot({ current: 1, schema: ApiKeyState })

export class ApiKey extends Domain.Aggregate("ApiKey", {
	id: ApiKeyId,
	state: ApiKeyStateSnapshot,
	initial: {
		status: "",
		name: "",
		hint: "",
		secret_hash: "",
		workspace_id: "",
		created_at: 0,
		archived_at: 0,
	},
	commands: [CreateApiKey, ArchiveApiKey],
	events: [ApiKeyCreated, ApiKeyArchived],
	keyOf: (cmd) => cmd.api_key_id,
	invariants: {
		StatusIsKnown: (s) =>
			[s.status === "", s.status === "active", s.status === "archived"].some((ok) => ok),
		UncreatedIsEmpty: (s) =>
			[
				s.status !== "",
				[
					s.name === "",
					s.hint === "",
					s.secret_hash === "",
					s.workspace_id === "",
					s.created_at === 0,
					s.archived_at === 0,
				].every((ok) => ok),
			].some((ok) => ok),
		CreatedHoldsHash: (s) => [s.status === "", s.secret_hash !== ""].some((ok) => ok),
		ActiveHasNoArchivedAt: (s) => [s.status !== "active", s.archived_at === 0].some((ok) => ok),
	},
	transitions: {
		ArchivedStaysArchived: ({ before, after }) =>
			[before.status !== "archived", after.status === "archived"].some((ok) => ok),
		HashNeverChangesOnceCreated: ({ before, after }) =>
			[before.status === "", after.secret_hash === before.secret_hash].some((ok) => ok),
		WorkspaceImmutable: ({ before, after }) =>
			[before.status === "", after.workspace_id === before.workspace_id].some((ok) => ok),
	},
	decide: {
		CreateApiKey: Effect.fn(function* (state, cmd) {
			if (state.status !== "") {
				return yield* new ApiKeyAlreadyExists({ api_key_id: cmd.api_key_id })
			}
			return [
				new ApiKeyCreated({
					name: cmd.name,
					hint: cmd.hint,
					secret_hash: cmd.secret_hash,
					workspace_id: cmd.workspace_id,
				}),
			]
		}),
		ArchiveApiKey: Effect.fn(function* (state, cmd) {
			if (state.status === "") {
				return yield* new ApiKeyNotFound({ api_key_id: cmd.api_key_id })
			}
			if (state.status === "archived") {
				return []
			}
			return [new ApiKeyArchived({})]
		}),
	},
	evolve: {
		"api_key.created": (_state, event, envelope) => ({
			status: "active" as const,
			name: event.name,
			hint: event.hint,
			secret_hash: event.secret_hash,
			workspace_id: event.workspace_id,
			created_at: DateTime.toEpochMillis(envelope.at),
			archived_at: 0,
		}),
		"api_key.archived": (state, _event, envelope) => ({
			...state,
			status: "archived" as const,
			archived_at: DateTime.toEpochMillis(envelope.at),
		}),
	},
}) {}
