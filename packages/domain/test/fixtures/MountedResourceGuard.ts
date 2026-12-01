import * as Domain from "@alchemy.run/domain"
import * as Boolean from "effect/Boolean"
import * as Schema from "effect/Schema"
import { File } from "../../src/File/File.aggregate.ts"
import { FileNotFound } from "../../src/File/FileNotFound.rejection.ts"
import { Artifact } from "../../src/Artifact/Artifact.aggregate.ts"
import { ArtifactNotFound } from "../../src/Artifact/ArtifactNotFound.rejection.ts"
import { ArtifactVersionNotFound } from "../../src/Artifact/PublishArtifact.command.ts"
import { MemoryStore } from "../../src/Memory/MemoryStore.aggregate.ts"
import { MemoryStoreArchivedError } from "../../src/Memory/MemoryStoreArchived.rejection.ts"
import { MemoryStoreNotFound } from "../../src/Memory/MemoryStoreNotFound.rejection.ts"
import { mountedRefusal, mountedKeys } from "../../src/Session/AdmissionMounts.ts"
import {
	FileMount,
	ArtifactMount,
	SkillMount,
	MemoryStoreResource,
	SessionResourceId,
	fileMountPath,
} from "../../src/Session/SessionResource.ts"

export class MountAccepted extends Domain.Event("mount.accepted", {}) {}
export class RecordMount extends Domain.Command("RecordMount", {
	input: { id: Schema.String },
	events: [MountAccepted],
}) {}
export class MountCheck extends Domain.Aggregate("MountCheck", {
	id: Schema.String,
	state: Schema.Struct({ accepted: Schema.Boolean }),
	initial: { accepted: false },
	commands: [RecordMount],
	keyOf: (cmd) => cmd.id,
	decide: { RecordMount: () => [new MountAccepted()] },
	evolve: { "mount.accepted": () => ({ accepted: true }) },
}) {}

const rejects = [
	FileNotFound,
	ArtifactNotFound,
	ArtifactVersionNotFound,
	MemoryStoreNotFound,
	MemoryStoreArchivedError,
] as const

const FileEvidence = Schema.Struct({
	file_id: FileMount.fields.file_id,
	size: FileMount.fields.size,
	sha256: FileMount.fields.sha256,
})

// The guard reads the owner, size and digest. Supply valid, distinct paths so
// counterexamples can replay without the solver having to generate paths.
const fileMounts = (resources: ReadonlyArray<typeof FileEvidence.Type>): ReadonlyArray<FileMount> =>
	resources.map((resource, index) => ({
		...resource,
		id: SessionResourceId.make(`mount-${index}`),
		type: "file",
		mount_path: fileMountPath(`proof-${index}.txt`),
	}))

export class CheckFile extends Domain.Command("CheckFile", {
	input: { resources: Schema.Array(FileEvidence) },
	events: [MountAccepted],
	rejects,
}) {}
export class CheckFileDecision extends Domain.Decision(CheckFile, {
	reads: { marker: MountCheck, files: File },
	keyOf: (cmd) => ({ marker: "check", files: mountedKeys(fileMounts(cmd.resources)).files }),
	decide: ({ marker, files }, cmd) =>
		mountedRefusal(fileMounts(cmd.resources), files, [], []) ?? [
			marker.record(new MountAccepted()),
		],
	transitions: {
		TheAcceptedFileIsReadyAndMatchesItsContent: ({ before, command }) =>
			Boolean.every([
				before.files.length === command.resources.length,
				before.files.every((file, index) =>
					Boolean.every([
						file.status === "ready",
						file.size === command.resources[index]?.size,
						file.sha256 === command.resources[index]?.sha256,
					]),
				),
			]),
	},
}) {}

export class CheckArtifact extends Domain.Command("CheckArtifact", {
	input: { resources: Schema.Tuple([Schema.Union([ArtifactMount, SkillMount])]) },
	events: [MountAccepted],
	rejects,
}) {}
export class CheckArtifactDecision extends Domain.Decision(CheckArtifact, {
	reads: { marker: MountCheck, artifacts: Artifact },
	keyOf: (cmd) => ({ marker: "check", artifacts: mountedKeys(cmd.resources).artifacts }),
	decide: ({ marker, artifacts }, cmd) =>
		mountedRefusal(cmd.resources, [], artifacts, []) ?? [marker.record(new MountAccepted())],
	transitions: {
		TheAcceptedArtifactIsActiveAtThePinnedVersion: ({ before, command }) =>
			Boolean.every([
				before.artifacts.length === command.resources.length,
				before.artifacts.every((artifact, index) =>
					Boolean.every([
						artifact.status === "active",
						(command.resources[index]?.version ?? 0) >= 1,
						(command.resources[index]?.version ?? 0) <= artifact.version,
					]),
				),
			]),
	},
}) {}

export class CheckMemoryStore extends Domain.Command("CheckMemoryStore", {
	input: { resources: Schema.Tuple([MemoryStoreResource]) },
	events: [MountAccepted],
	rejects,
}) {}

export class CheckMemoryStoreDecision extends Domain.Decision(CheckMemoryStore, {
	reads: { marker: MountCheck, memoryStores: MemoryStore },
	keyOf: (cmd) => ({ marker: "check", memoryStores: mountedKeys(cmd.resources).memoryStores }),
	decide: ({ marker, memoryStores }, cmd) =>
		mountedRefusal(cmd.resources, [], [], memoryStores) ?? [marker.record(new MountAccepted())],
	transitions: {
		TheAcceptedMemoryStoreIsActive: ({ before, command }) =>
			Boolean.every([
				before.memoryStores.length === command.resources.length,
				before.memoryStores.every((store) => store.status === "active"),
			]),
	},
}) {}

const ArtifactEvidence = Schema.Struct({
	artifact_id: ArtifactMount.fields.artifact_id,
	version: ArtifactMount.fields.version,
})
const MixedEvidence = Schema.Struct({
	file: FileEvidence,
	artifact: ArtifactEvidence,
	skill: ArtifactEvidence,
	memory_store_id: MemoryStoreResource.fields.memory_store_id,
})

// Give the solver valid distinct paths while it varies the owner IDs, versions and file content.
const mixedMounts = (cmd: typeof MixedEvidence.Type) => [
	...fileMounts([cmd.file]),
	{
		...cmd.artifact,
		id: SessionResourceId.make("mount-artifact"),
		type: "artifact" as const,
		manifest: "manifest",
		name: "Reference",
		mount_path: "/mnt/artifacts/reference",
	},
	{
		...cmd.skill,
		id: SessionResourceId.make("mount-skill"),
		type: "skill" as const,
		manifest: "manifest",
		name: "reading",
		description: "Read the label.",
		mount_path: "/mnt/skills/reading",
	},
	{
		id: SessionResourceId.make("mount-memory"),
		type: "memory_store" as const,
		memory_store_id: cmd.memory_store_id,
		access: "read_only" as const,
		instructions: null,
		name: "Labels",
		description: "Saved labels.",
		mount_path: "/mnt/memory/labels",
	},
]

export class CheckMixedMounts extends Domain.Command("CheckMixedMounts", {
	input: MixedEvidence.fields,
	events: [MountAccepted],
	rejects,
}) {}
export class CheckMixedMountsDecision extends Domain.Decision(CheckMixedMounts, {
	reads: { marker: MountCheck, files: File, artifacts: Artifact, memoryStores: MemoryStore },
	keyOf: (cmd) => ({ marker: "check", ...mountedKeys(mixedMounts(cmd)) }),
	decide: ({ marker, files, artifacts, memoryStores }, cmd) =>
		mountedRefusal(mixedMounts(cmd), files, artifacts, memoryStores) ?? [
			marker.record(new MountAccepted()),
		],
	transitions: {
		MixedAdmissionRequiresEveryMount: ({ before, command }) =>
			Boolean.every([
				before.files.length === 1,
				before.artifacts.length === 2,
				before.memoryStores.length === 1,
				before.files[0]?.status === "ready",
				before.files[0]?.size === command.file.size,
				before.files[0]?.sha256 === command.file.sha256,
				before.artifacts[0]?.status === "active",
				command.artifact.version <= (before.artifacts[0]?.version ?? 0),
				before.artifacts[1]?.status === "active",
				command.skill.version <= (before.artifacts[1]?.version ?? 0),
				before.memoryStores[0]?.status === "active",
			]),
	},
}) {}
