import * as Domain from "@alchemy.run/domain"
import { ArtifactPublicationVisibility, DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import { versionedSnapshot } from "@checkfu/snapshots/VersionedSnapshot"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import {
	AddArtifactVersion,
	ArtifactVersionAdded,
	ArtifactVersionConflict,
} from "./AddArtifactVersion.command.ts"
import { ArtifactId } from "./Artifact.id.ts"
import { ArtifactNotFound } from "./ArtifactNotFound.rejection.ts"
import {
	ArtifactIdempotencyKeyClaimed,
	ClaimArtifactIdempotencyKey,
} from "./ClaimArtifactIdempotencyKey.command.ts"
import { ArtifactWriteRequest, NonNegativeInt } from "./ArtifactTypes.ts"
import { ArtifactAlreadyExists, ArtifactCreated, CreateArtifact } from "./CreateArtifact.command.ts"
import { ArtifactReservationLapsed } from "./ArtifactReservationLapsed.rejection.ts"
import { ArtifactDeleted, DeleteArtifact } from "./DeleteArtifact.command.ts"
import {
	ArtifactReservationExpired,
	ExpireArtifactReservation,
} from "./ExpireArtifactReservation.command.ts"
import {
	ArtifactPublicationConflict,
	ArtifactPublished,
	ArtifactVersionNotFound,
	PublishArtifact,
} from "./PublishArtifact.command.ts"
import { ArtifactReserved, ReserveArtifact } from "./ReserveArtifact.command.ts"
import { ArtifactUnpublished, UnpublishArtifact } from "./UnpublishArtifact.command.ts"

export const ArtifactState = Schema.Struct({
	status: Schema.Literals(["", "active", "deleted"]),
	workspace_id: Schema.String.pipe(
		Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_WORKSPACE_ID)),
	),
	version: NonNegativeInt,
	name: Schema.String,
	manifest: Schema.String,
	capabilities: Schema.String,
	made_from: Schema.String,
	creation_request: ArtifactWriteRequest,
	version_request: ArtifactWriteRequest,
	file_count: NonNegativeInt,
	total_bytes: NonNegativeInt,
	reservations: NonNegativeInt,
	open_reservation: NonNegativeInt,
	created_at: NonNegativeInt,
	updated_at: NonNegativeInt,
	publication_token: Schema.String,
	pinned_version: NonNegativeInt,
	published_at: NonNegativeInt,
	public_access: Schema.Literals(["", "view", "read", "write"]),
	public_grant: Schema.String,
	publication_visibility: Schema.optionalKey(ArtifactPublicationVisibility),
})
export type ArtifactState = typeof ArtifactState.Type

export const ARTIFACT_STATE_SCHEMA_VERSION = 1 as const

export const ArtifactStateSnapshot = versionedSnapshot({
	current: ARTIFACT_STATE_SCHEMA_VERSION,
	schema: ArtifactState,
})

export class Artifact extends Domain.Aggregate("Artifact", {
	id: ArtifactId,
	state: ArtifactStateSnapshot,
	initial: {
		status: "",
		workspace_id: "",
		version: 0,
		name: "",
		manifest: "",
		capabilities: "",
		made_from: "",
		creation_request: "",
		version_request: "",
		file_count: 0,
		total_bytes: 0,
		reservations: 0,
		open_reservation: 0,
		created_at: 0,
		updated_at: 0,
		publication_token: "",
		pinned_version: 0,
		published_at: 0,
		public_access: "",
		public_grant: "",
	},
	commands: [
		ReserveArtifact,
		ExpireArtifactReservation,
		CreateArtifact,
		AddArtifactVersion,
		DeleteArtifact,
		PublishArtifact,
		UnpublishArtifact,
		ClaimArtifactIdempotencyKey,
	],
	keyOf: (cmd) => cmd.artifact_id,
	invariants: {
		StatusIsKnown: (s) =>
			[s.status === "", s.status === "active", s.status === "deleted"].some((ok) => ok),
		CreatedExactlyWhenVersioned: (s) =>
			[
				[
					s.status === "",
					s.workspace_id === "",
					s.version === 0,
					s.name === "",
					s.manifest === "",
				].every((ok) => ok),
				[
					s.status !== "",
					s.workspace_id !== "",
					s.version >= 1,
					s.name !== "",
					s.manifest !== "",
				].every((ok) => ok),
			].some((ok) => ok),
		ADeletedArtifactIsNotPublished: (s) =>
			[s.status !== "deleted", s.publication_token === ""].some((ok) => ok),
		PublishedOnlyOnceCreated: (s) => [s.publication_token === "", s.status !== ""].some((ok) => ok),
		UnpublishedHoldsNoSettings: (s) =>
			[
				s.publication_token !== "",
				[
					s.pinned_version === 0,
					s.published_at === 0,
					s.public_access === "",
					s.public_grant === "",
				].every((ok) => ok),
			].some((ok) => ok),
		APublicationHasAnAccessLevel: (s) =>
			[s.publication_token === "", s.public_access !== ""].some((ok) => ok),
		OnlyAReadOrWritePublicationGrantsData: (s) =>
			[s.public_grant === "", s.public_access === "read", s.public_access === "write"].some(
				(ok) => ok,
			),
		PinnedVersionWithinHead: (s) => s.pinned_version <= s.version,
		AReservationIsOpenOnlyBeforeCreation: (s) =>
			[s.open_reservation === 0, s.status === ""].some((ok) => ok),
		OnlyTheLatestReservationIsOpen: (s) =>
			[s.open_reservation === 0, s.open_reservation === s.reservations].some((ok) => ok),
	},
	transitions: {
		WorkspaceImmutable: ({ before, after }) =>
			[before.status === "", after.workspace_id === before.workspace_id].some((ok) => ok),
		AWriteRecordsItsRequest: ({ before, after, command }) => {
			if (command._tag === "CreateArtifact") {
				return [after.version === before.version, after.creation_request === command.request].some(
					(ok) => ok,
				)
			}
			if (command._tag === "AddArtifactVersion") {
				return [after.version === before.version, after.version_request === command.request].some(
					(ok) => ok,
				)
			}
			return true
		},
		ACommittedCreationKeepsItsRequest: ({ before, after }) =>
			[before.version === 0, before.creation_request === after.creation_request].some((ok) => ok),
		CreatedArtifactNeverReturnsToUninitialized: ({ before, after }) =>
			[before.status === "", after.status !== ""].some((ok) => ok),
		DeletedStaysDeleted: ({ before, after }) =>
			[
				before.status !== "deleted",
				[
					after.status === "deleted",
					after.version === before.version,
					after.name === before.name,
					after.manifest === before.manifest,
				].every((ok) => ok),
			].some((ok) => ok),
		NameNeverChangesOnceCreated: ({ before, after }) =>
			[before.status === "", after.name === before.name].some((ok) => ok),
		VersionGrowsByOneOrNotAtAll: ({ before, after }) =>
			[
				[
					before.status === "",
					[
						[after.status === "", after.version === 0].every((ok) => ok),
						[after.status === "active", after.version === 1].every((ok) => ok),
					].some((ok) => ok),
				].every((ok) => ok),
				[
					before.status !== "",
					after.status !== "",
					[
						[after.version === before.version, after.manifest === before.manifest].every(
							(ok) => ok,
						),
						[
							before.status === "active",
							after.status === "active",
							after.version === before.version + 1,
						].every((ok) => ok),
					].some((ok) => ok),
				].every((ok) => ok),
			].some((ok) => ok),
		AddedVersionRecordsItsManifest: ({ before, after, command }) => {
			if (command._tag !== "AddArtifactVersion") {
				return true
			}
			return [
				after.version === before.version,
				[before.version === command.expected_version, after.manifest === command.manifest].every(
					(ok) => ok,
				),
			].some((ok) => ok)
		},
		ANewVersionRecordsTheCapabilitiesItWasGiven: ({ after, command, events }) => {
			if (command._tag !== "CreateArtifact" && command._tag !== "AddArtifactVersion") {
				return true
			}
			return [events.length === 0, after.capabilities === command.capabilities].some((ok) => ok)
		},
		OnlyANewVersionChangesTheCapabilities: ({ before, after, command }) =>
			[
				command._tag === "CreateArtifact",
				command._tag === "AddArtifactVersion",
				after.capabilities === before.capabilities,
			].some((ok) => ok),
		ANewVersionRecordsWhatItWasMadeFrom: ({ before, after, command }) => {
			if (command._tag !== "CreateArtifact" && command._tag !== "AddArtifactVersion") {
				return true
			}
			return [after.version === before.version, after.made_from === command.made_from].some(
				(ok) => ok,
			)
		},
		OnlyANewVersionChangesWhatItWasMadeFrom: ({ before, after }) =>
			[after.version !== before.version, after.made_from === before.made_from].some((ok) => ok),
		ReservationsAreNumberedInOrder: ({ before, after, command }) =>
			[
				after.reservations === before.reservations,
				[command._tag === "ReserveArtifact", after.reservations === before.reservations + 1].every(
					(ok) => ok,
				),
			].some((ok) => ok),
		CreatingTakesTheOpenReservation: ({ before, after, command }) => {
			if (command._tag !== "CreateArtifact") {
				return true
			}
			return [
				after.status === before.status,
				[before.open_reservation !== 0, before.open_reservation === command.reservation].every(
					(ok) => ok,
				),
			].some((ok) => ok)
		},
		ATokenIsOnlyOpenedOrDropped: ({ before, after }) =>
			[
				after.publication_token === before.publication_token,
				before.publication_token === "",
				after.publication_token === "",
			].some((ok) => ok),
		UnpublishDropsTheToken: ({ after, command }) =>
			[command._tag !== "UnpublishArtifact", after.publication_token === ""].some((ok) => ok),
		PublishKeepsTheTokenOrTakesTheFreshOne: ({ before, after, command }) => {
			if (command._tag !== "PublishArtifact") {
				return true
			}
			return [
				after.publication_token === before.publication_token,
				[before.publication_token === "", after.publication_token === command.token].every(
					(ok) => ok,
				),
			].some((ok) => ok)
		},
		PublishServesAVersionTheArtifactHas: ({ before, after, command }) => {
			if (command._tag !== "PublishArtifact") {
				return true
			}
			return [
				[
					after.publication_token === before.publication_token,
					after.pinned_version === before.pinned_version,
					after.published_at === before.published_at,
				].every((ok) => ok),
				[
					before.status === "active",
					after.publication_token !== "",
					command.pinned_version <= before.version,
					after.pinned_version === command.pinned_version,
				].every((ok) => ok),
			].some((ok) => ok)
		},
		AChangedPublicationMatchesItsCondition: ({ before, after, command }) => {
			if (command._tag !== "PublishArtifact" || command.if_current === undefined) {
				return true
			}
			const expected = command.if_current
			return [
				[
					after.publication_token === before.publication_token,
					after.pinned_version === before.pinned_version,
					after.public_access === before.public_access,
					after.public_grant === before.public_grant,
					after.publication_visibility === before.publication_visibility,
				].every((ok) => ok),
				[
					before.version === expected.head_version,
					before.publication_token === expected.token,
					before.pinned_version === expected.pinned_version,
					before.public_access === expected.access,
					before.public_grant === expected.grant,
					[
						expected.visibility === undefined,
						expected.visibility ===
							(before.publication_visibility ?? command.legacy_visibility ?? "public"),
					].some((ok) => ok),
				].every((ok) => ok),
			].some((ok) => ok)
		},
		OnlyAnExplicitPublishChangesVisibility: ({ before, after, command }) =>
			[
				after.publication_visibility === before.publication_visibility,
				command._tag === "PublishArtifact" &&
					command.visibility !== undefined &&
					after.publication_visibility === command.visibility &&
					after.publication_token !== "",
			].some((ok) => ok),
		ARevokedPublicationMatchesItsCondition: ({ before, after, command }) => {
			if (command._tag !== "UnpublishArtifact" || command.if_current === undefined) {
				return true
			}
			return [
				after.publication_token === before.publication_token,
				before.publication_token === command.if_current,
			].some((ok) => ok)
		},
		APublicationStartsAtViewUnlessGranted: ({ before, after, command }) => {
			if (command._tag !== "PublishArtifact") {
				return true
			}
			return [
				before.publication_token !== "",
				after.publication_token === "",
				command.access !== "",
				after.public_access === "view",
			].some((ok) => ok)
		},
		OnlyAnExplicitGrantChangesWhatThePublicMayDo: ({ before, after, command }) => {
			if (command._tag === "PublishArtifact" && command.access !== "") {
				return true
			}
			return [
				[
					after.public_access === before.public_access,
					after.public_grant === before.public_grant,
				].every((ok) => ok),
				before.publication_token === "",
				after.publication_token === "",
			].some((ok) => ok)
		},
		AnExplicitGrantIsRecordedAsGiven: ({ before, after, command }) => {
			if (command._tag !== "PublishArtifact" || command.access === "") {
				return true
			}
			return [
				before.status !== "active",
				command.pinned_version > before.version,
				[
					after.public_access === command.access,
					[command.access === "view", after.public_grant === command.grant].some((ok) => ok),
				].every((ok) => ok),
			].some((ok) => ok)
		},
		ClaimingAKeyChangesNoState: ({ before, after, command }) =>
			[
				command._tag !== "ClaimArtifactIdempotencyKey",
				[
					after.status === before.status,
					after.version === before.version,
					after.name === before.name,
					after.manifest === before.manifest,
					after.reservations === before.reservations,
					after.open_reservation === before.open_reservation,
					after.created_at === before.created_at,
					after.updated_at === before.updated_at,
					after.publication_token === before.publication_token,
					after.pinned_version === before.pinned_version,
					after.published_at === before.published_at,
					after.public_access === before.public_access,
					after.public_grant === before.public_grant,
				].every((ok) => ok),
			].some((ok) => ok),
	},
	decide: {
		ReserveArtifact: (state, _cmd, ctx) =>
			state.status !== ""
				? new ArtifactAlreadyExists({ artifact_id: ctx.id })
				: [new ArtifactReserved({ reservation: state.reservations + 1 })],
		ExpireArtifactReservation: (state, cmd) =>
			[state.status === "", state.open_reservation === cmd.reservation].every((ok) => ok)
				? [new ArtifactReservationExpired({ reservation: cmd.reservation })]
				: [],
		CreateArtifact: (state, cmd, ctx) => {
			if (state.status !== "") {
				return new ArtifactAlreadyExists({ artifact_id: ctx.id })
			}
			if (state.open_reservation === 0 || state.open_reservation !== cmd.reservation) {
				return new ArtifactReservationLapsed({ artifact_id: ctx.id })
			}
			return [
				new ArtifactCreated({
					workspace_id: cmd.workspace_id ?? DEFAULT_WORKSPACE_ID,
					version: 1,
					name: cmd.name,
					manifest: cmd.manifest,
					capabilities: cmd.capabilities,
					made_from: cmd.made_from,
					request: cmd.request,
					...(cmd.origin_session_id === undefined
						? {}
						: { origin_session_id: cmd.origin_session_id }),
					file_count: cmd.file_count,
					total_bytes: cmd.total_bytes,
				}),
			]
		},
		AddArtifactVersion: (state, cmd, ctx) => {
			if (state.status !== "active") {
				return new ArtifactNotFound({ artifact_id: ctx.id })
			}
			if (cmd.expected_version !== state.version) {
				return new ArtifactVersionConflict({
					artifact_id: ctx.id,
					expected_version: cmd.expected_version,
					current_version: state.version,
				})
			}
			return [
				new ArtifactVersionAdded({
					version: state.version + 1,
					manifest: cmd.manifest,
					capabilities: cmd.capabilities,
					made_from: cmd.made_from,
					request: cmd.request,
					...(cmd.origin_session_id === undefined
						? {}
						: { origin_session_id: cmd.origin_session_id }),
					file_count: cmd.file_count,
					total_bytes: cmd.total_bytes,
				}),
			]
		},
		DeleteArtifact: (state, _cmd, ctx) => {
			if (state.status !== "active") {
				return new ArtifactNotFound({ artifact_id: ctx.id })
			}
			return [new ArtifactDeleted()]
		},
		PublishArtifact: (state, cmd, ctx) => {
			if (state.status !== "active") {
				return new ArtifactNotFound({ artifact_id: ctx.id })
			}
			const expected = cmd.if_current
			if (
				expected !== undefined &&
				![
					state.version === expected.head_version,
					state.publication_token === expected.token,
					state.pinned_version === expected.pinned_version,
					state.public_access === expected.access,
					state.public_grant === expected.grant,
					expected.visibility === undefined ||
						expected.visibility ===
							(state.publication_visibility ?? cmd.legacy_visibility ?? "public"),
				].every((matches) => matches)
			) {
				return new ArtifactPublicationConflict({ artifact_id: ctx.id })
			}
			if (cmd.pinned_version > state.version) {
				return new ArtifactVersionNotFound({ artifact_id: ctx.id, version: cmd.pinned_version })
			}
			const kept = state.public_access === "" ? "view" : state.public_access
			const access = cmd.access === "" ? kept : cmd.access
			const granted = cmd.access === "" ? state.public_grant : cmd.grant
			const grant = access === "view" ? "" : granted
			return [
				state.publication_token !== "",
				state.pinned_version === cmd.pinned_version,
				state.public_access === access,
				state.public_grant === grant,
				cmd.visibility === undefined || state.publication_visibility === cmd.visibility,
			].every((ok) => ok)
				? []
				: [
						new ArtifactPublished({
							token: state.publication_token === "" ? cmd.token : state.publication_token,
							pinned_version: cmd.pinned_version,
							access,
							grant,
							...(cmd.visibility === undefined ? {} : { visibility: cmd.visibility }),
						}),
					]
		},
		UnpublishArtifact: (state, cmd, ctx) => {
			if (state.status !== "active") {
				return new ArtifactNotFound({ artifact_id: ctx.id })
			}
			if (cmd.if_current !== undefined && state.publication_token !== cmd.if_current) {
				return new ArtifactPublicationConflict({ artifact_id: ctx.id })
			}
			return state.publication_token === "" ? [] : [new ArtifactUnpublished()]
		},
		ClaimArtifactIdempotencyKey: (state, cmd, ctx) =>
			state.status !== "active"
				? new ArtifactNotFound({ artifact_id: ctx.id })
				: [new ArtifactIdempotencyKeyClaimed({ fingerprint: cmd.fingerprint })],
	},
	reply: {
		ReserveArtifact: (state) => ({ reservation: state.reservations }),
		CreateArtifact: (state) => ({ version: state.version }),
		AddArtifactVersion: (state) => ({ version: state.version }),
	},
	evolve: {
		"artifact.reserved": (state, e) =>
			state.status === ""
				? { ...state, reservations: e.reservation, open_reservation: e.reservation }
				: state,
		"artifact.reservation_expired": (state, e) =>
			state.open_reservation === e.reservation ? { ...state, open_reservation: 0 } : state,
		"artifact.created": (state, e, envelope) =>
			state.status === ""
				? {
						...state,
						status: "active" as const,
						workspace_id: e.workspace_id,
						open_reservation: 0,
						version: e.version,
						name: e.name,
						manifest: e.manifest,
						capabilities: e.capabilities,
						made_from: e.made_from,
						creation_request: e.request,
						file_count: e.file_count,
						total_bytes: e.total_bytes,
						created_at: DateTime.toEpochMillis(envelope.at),
						updated_at: DateTime.toEpochMillis(envelope.at),
					}
				: state,
		"artifact.version_added": (state, e, envelope) =>
			state.status === "active"
				? {
						...state,
						version: e.version,
						manifest: e.manifest,
						capabilities: e.capabilities,
						made_from: e.made_from,
						version_request: e.request,
						file_count: e.file_count,
						total_bytes: e.total_bytes,
						updated_at: DateTime.toEpochMillis(envelope.at),
					}
				: state,
		"artifact.deleted": (state) =>
			state.status === "active"
				? {
						...state,
						status: "deleted" as const,
						publication_token: "",
						pinned_version: 0,
						published_at: 0,
						public_access: "" as const,
						public_grant: "",
					}
				: state,
		"artifact.published": (state, e, envelope) =>
			state.status === "active"
				? {
						...state,
						publication_token: e.token,
						pinned_version: e.pinned_version,
						published_at: DateTime.toEpochMillis(envelope.at),
						public_access: e.access,
						public_grant: e.grant,
						...(e.visibility === undefined ? {} : { publication_visibility: e.visibility }),
					}
				: state,
		"artifact.unpublished": (state) =>
			state.status === "active"
				? {
						...state,
						publication_token: "",
						pinned_version: 0,
						published_at: 0,
						public_access: "" as const,
						public_grant: "",
					}
				: state,
		"artifact.idempotency_key_claimed": (state) => state,
	},
}) {}
