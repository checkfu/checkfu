import * as Domain from "@alchemy.run/domain"
import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import { versionedSnapshot } from "@checkfu/snapshots/VersionedSnapshot"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import {
	EMPTY_RESOURCE_METADATA,
	ResourceConfigurationVersion,
	StoredResourceMetadata,
} from "../ResourceMetadata.ts"
import {
	EMPTY_RESOURCE_TIMESTAMPS,
	millisOf,
	resourceTimestampFields,
} from "../ResourceTimestamps.ts"
import { CredentialDetached } from "./ArchiveCredential.command.ts"
import { ArchiveVault, VaultArchived } from "./ArchiveVault.command.ts"
import { ConfirmVaultSealed, VaultSecretsSealed } from "./ConfirmVaultSealed.command.ts"
import { CredentialErasureCounted } from "./ConfirmCredentialErased.command.ts"
import { CredentialStorageCounted } from "./ConfirmCredentialStored.command.ts"
import { CredentialAttached } from "./CreateCredential.command.ts"
import { CreateVault, VaultAlreadyExists, VaultCreated } from "./CreateVault.command.ts"
import { DeleteVault, VaultDeleted } from "./DeleteVault.command.ts"
import { RetryVaultSeal, VaultSealRetryDue } from "./RetryVaultSeal.command.ts"
import { CredentialReleased } from "./RetireCredential.command.ts"
import { VaultConfigurationConflict, UpdateVault, VaultRenamed } from "./UpdateVault.command.ts"
import { VaultId } from "./Vault.id.ts"
import { VaultArchivedError } from "./VaultArchived.rejection.ts"
import { VaultNotFound } from "./VaultNotFound.rejection.ts"
import { MAX_VAULT_CREDENTIALS } from "./VaultTypes.ts"

export const VaultState = Schema.Struct({
	status: Schema.Literals(["", "active", "archived", "deleted"]),
	workspace_id: Schema.String.pipe(
		Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_WORKSPACE_ID)),
	),
	display_name: Schema.String,
	metadata: StoredResourceMetadata,
	configuration_version: ResourceConfigurationVersion,
	storing: Schema.Int,
	held: Schema.Int,
	erasing: Schema.Int,
	last_attached: Schema.String,
	releasing: Schema.String,
	sealed: Schema.Boolean,
	...resourceTimestampFields,
})
export type VaultState = typeof VaultState.Type

export const VAULT_STATE_SCHEMA_VERSION = 1 as const

export const VaultStateSnapshot = versionedSnapshot({
	current: VAULT_STATE_SCHEMA_VERSION,
	schema: VaultState,
})

export class Vault extends Domain.Aggregate("Vault", {
	id: VaultId,
	state: VaultStateSnapshot,
	initial: {
		status: "",
		workspace_id: "",
		display_name: "",
		metadata: EMPTY_RESOURCE_METADATA,
		configuration_version: 0,
		storing: 0,
		held: 0,
		erasing: 0,
		last_attached: "",
		releasing: "",
		sealed: false,
		...EMPTY_RESOURCE_TIMESTAMPS,
	},
	commands: [
		CreateVault,
		UpdateVault,
		ArchiveVault,
		DeleteVault,
		ConfirmVaultSealed,
		RetryVaultSeal,
	],
	events: [
		CredentialAttached,
		CredentialDetached,
		CredentialStorageCounted,
		CredentialErasureCounted,
		CredentialReleased,
	],
	keyOf: (cmd) => cmd.vault_id,
	invariants: {
		StatusIsKnown: (s) =>
			[
				s.status === "",
				s.status === "active",
				s.status === "archived",
				s.status === "deleted",
			].some((ok) => ok),
		NamedExactlyWhenCreated: (s) =>
			[
				[s.status === "", s.workspace_id === "", s.display_name === ""].every((ok) => ok),
				[s.status !== "", s.workspace_id !== "", s.display_name !== ""].every((ok) => ok),
			].some((ok) => ok),
		OnlyAnActiveVaultHoldsCredentials: (s) =>
			[s.status === "active", [s.held === 0, s.storing === 0].every((none) => none)].some(
				(ok) => ok,
			),
		HoldsAtMostTheCredentialLimit: (s) =>
			[s.held >= 0, s.storing >= 0, s.held + s.storing <= MAX_VAULT_CREDENTIALS].every((ok) => ok),
		NeverCountsFewerThanNoSecretsErasing: (s) => s.erasing >= 0,
		OnlyAnEndedVaultIsSealed: (s) =>
			[!s.sealed, s.status === "archived", s.status === "deleted"].some((ok) => ok),
		OnlyAnEndedVaultReleasesCredentials: (s) =>
			[s.status === "archived", s.status === "deleted", s.releasing === ""].some((ok) => ok),
	},
	transitions: {
		OnlyAConfigurationUpdateAdvancesItsVersion: ({ before, after, command, events }) =>
			after.configuration_version ===
			before.configuration_version + (command._tag === "UpdateVault" && events.length > 0 ? 1 : 0),
		StaleConfigurationCannotChangeIt: ({ before, after, command, events }) =>
			(command._tag !== "UpdateVault" && command._tag !== "ArchiveVault") ||
			command.expected_configuration_version === undefined ||
			command.expected_configuration_version === before.configuration_version ||
			(events.length === 0 &&
				after.configuration_version === before.configuration_version &&
				after.status === before.status),
		CreatedVaultNeverReturnsToUninitialized: ({ before, after }) =>
			[before.status === "", after.status !== ""].some((ok) => ok),
		ArchivedNeverReactivates: ({ before, after }) =>
			[before.status !== "archived", after.status === "archived", after.status === "deleted"].some(
				(ok) => ok,
			),
		ASealedVaultStaysSealed: ({ before, after }) => !before.sealed || after.sealed,
		DeletedStaysDeleted: ({ before, after }) =>
			[before.status !== "deleted", after.status === "deleted"].some((ok) => ok),
		OnlyRenamingChangesTheName: ({ before, after, command }) =>
			[
				before.status === "",
				command._tag === "UpdateVault",
				after.display_name === before.display_name,
			].some((ok) => ok),
		AnEndedVaultKeepsWhatItAttachedLast: ({ before, after }) =>
			[
				[before.status === "", before.status === "active"].some((open) => open),
				after.last_attached === before.last_attached,
			].some((ok) => ok),
		AnEndingVaultStillOwesEverySecretItHeld: ({ before, after }) =>
			[
				before.status !== "active",
				after.status === "active",
				[
					after.erasing === before.erasing + before.held + before.storing,
					after.releasing === before.last_attached,
				].every((ok) => ok),
			].some((ok) => ok),
		WorkspaceImmutable: ({ before, after }) =>
			[before.status === "", after.workspace_id === before.workspace_id].some((ok) => ok),
	},
	decide: {
		CreateVault: (state, cmd, ctx) => {
			if (state.status !== "") {
				return new VaultAlreadyExists({ vault_id: ctx.id })
			}
			return [
				new VaultCreated({
					workspace_id: cmd.workspace_id ?? DEFAULT_WORKSPACE_ID,
					display_name: cmd.display_name,
					metadata: cmd.metadata ?? EMPTY_RESOURCE_METADATA,
				}),
			]
		},
		UpdateVault: (state, cmd, ctx) => {
			if ([state.status === "", state.status === "deleted"].some((gone) => gone)) {
				return new VaultNotFound({ vault_id: ctx.id })
			}
			if (state.status !== "active") {
				return new VaultArchivedError({ vault_id: ctx.id })
			}
			if (
				cmd.expected_configuration_version !== undefined &&
				cmd.expected_configuration_version !== state.configuration_version
			) {
				return new VaultConfigurationConflict({ vault_id: ctx.id })
			}
			if (cmd.changes.display_name === undefined && cmd.changes.metadata === undefined) {
				return []
			}
			return [
				new VaultRenamed({
					display_name: cmd.changes.display_name ?? state.display_name,
					...(cmd.changes.metadata === undefined ? {} : { metadata: cmd.changes.metadata }),
				}),
			]
		},
		ArchiveVault: (state, cmd, ctx) => {
			if ([state.status === "", state.status === "deleted"].some((gone) => gone)) {
				return new VaultNotFound({ vault_id: ctx.id })
			}
			if (state.status === "archived") {
				return []
			}
			if (
				cmd.expected_configuration_version !== undefined &&
				cmd.expected_configuration_version !== state.configuration_version
			) {
				return new VaultConfigurationConflict({ vault_id: ctx.id })
			}
			return [new VaultArchived({ next: state.last_attached })]
		},
		DeleteVault: (state, _cmd, ctx) => {
			if (state.status === "") {
				return new VaultNotFound({ vault_id: ctx.id })
			}
			if (state.status === "deleted") {
				return []
			}
			return [new VaultDeleted({ next: state.last_attached })]
		},
		ConfirmVaultSealed: (state) =>
			[
				!state.sealed,
				[state.status === "archived", state.status === "deleted"].some((ended) => ended),
			].every((ok) => ok)
				? [new VaultSecretsSealed()]
				: [],
		RetryVaultSeal: (state) =>
			[
				!state.sealed,
				[state.status === "archived", state.status === "deleted"].some((ended) => ended),
			].every((ok) => ok)
				? [new VaultSealRetryDue()]
				: [],
	},
	evolve: {
		"vault.seal_retry_due": (state) => state,
		"vault.secrets_sealed": (state) =>
			[state.status === "archived", state.status === "deleted"].some((ended) => ended)
				? { ...state, sealed: true }
				: state,
		"vault.created": (state, e, envelope) =>
			state.status === ""
				? {
						status: "active" as const,
						workspace_id: e.workspace_id,
						display_name: e.display_name,
						metadata: e.metadata,
						configuration_version: state.configuration_version,
						storing: 0,
						held: 0,
						erasing: 0,
						last_attached: "",
						releasing: "",
						sealed: false,
						created_at: millisOf(envelope),
						updated_at: millisOf(envelope),
						archived_at: null,
					}
				: state,
		"vault.renamed": (state, e, envelope) =>
			state.status === "active"
				? {
						...state,
						updated_at: millisOf(envelope),
						display_name: e.display_name,
						metadata: e.metadata ?? state.metadata,
						configuration_version: state.configuration_version + 1,
					}
				: state,
		"vault.credential_attached": (state, e) =>
			state.status === "active"
				? {
						...state,
						storing: state.storing + 1,
						last_attached: e.credential_id,
					}
				: state,
		"vault.credential_storage_counted": (state) =>
			[state.status === "active", state.storing > 0].every((ok) => ok)
				? { ...state, storing: state.storing - 1, held: state.held + 1 }
				: state,
		"vault.credential_detached": (state, e) =>
			e.custody === "storing"
				? [state.status === "active", state.storing > 0].every((ok) => ok)
					? { ...state, storing: state.storing - 1, erasing: state.erasing + 1 }
					: state
				: [state.status === "active", state.held > 0].every((ok) => ok)
					? { ...state, held: state.held - 1, erasing: state.erasing + 1 }
					: state,
		"vault.credential_erasure_counted": (state) =>
			state.erasing > 0 ? { ...state, erasing: state.erasing - 1 } : state,
		"vault.credential_released": (state, e) =>
			[
				[state.status === "archived", state.status === "deleted"].some((ended) => ended),
				state.releasing === e.credential_id,
			].every((ok) => ok)
				? { ...state, releasing: e.next }
				: state,
		"vault.archived": (state, _e, envelope) =>
			state.status === "active"
				? {
						...state,
						status: "archived" as const,
						updated_at: millisOf(envelope),
						archived_at: millisOf(envelope),
						storing: 0,
						held: 0,
						erasing: state.erasing + state.held + state.storing,
						releasing: state.last_attached,
					}
				: state,
		"vault.deleted": (state) =>
			[state.status === "active", state.status === "archived"].some((live) => live)
				? {
						...state,
						status: "deleted" as const,
						storing: 0,
						held: 0,
						erasing: state.erasing + state.held + state.storing,
						releasing: state.last_attached,
					}
				: state,
	},
}) {}
