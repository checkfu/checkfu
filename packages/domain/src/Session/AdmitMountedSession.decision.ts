import { sessionModelSpendLimitOf } from "./MarkSessionModelSpendBlocked.command.ts"
import * as Domain from "@alchemy.run/domain"
import { AutomationId, WorkflowSessionLink } from "../Automation/Automation.id.ts"
import * as Schema from "effect/Schema"
import { Agent } from "../Agent/Agent.aggregate.ts"
import { Artifact } from "../Artifact/Artifact.aggregate.ts"
import { ArtifactNotFound } from "../Artifact/ArtifactNotFound.rejection.ts"
import { ArtifactVersionNotFound } from "../Artifact/PublishArtifact.command.ts"
import {
	IncomingAutomationEvent,
	incomingEventMessage,
} from "../Automation/IncomingAutomationEvent.ts"
import { Environment } from "../Environment/Environment.aggregate.ts"
import { File } from "../File/File.aggregate.ts"
import { FileNotFound } from "../File/FileNotFound.rejection.ts"
import { MemoryStore } from "../Memory/MemoryStore.aggregate.ts"
import { MemoryStoreArchivedError } from "../Memory/MemoryStoreArchived.rejection.ts"
import { MemoryStoreNotFound } from "../Memory/MemoryStoreNotFound.rejection.ts"
import { admissionFields, admissionRejections } from "./AdmitSession.command.ts"
import { artifactMounts, mountedKeys, mountedRefusal } from "./AdmissionMounts.ts"
import { admissionRefusal } from "./AdmissionRefusal.ts"
import {
	SessionAlreadyExists,
	SessionCreated,
	sessionOverridesOf,
	sessionTagsOf,
} from "./CreateSession.command.ts"
import { InitialMessages } from "./InitialMessages.ts"
import { SessionStatusRunning, UserMessage, UserMessageContent } from "./SendUserMessage.command.ts"
import { Session } from "./Session.aggregate.ts"
import { SessionOverridesText } from "./SessionRuntime.ts"
import { SessionResources, filesOf, memoryStoresOf } from "./SessionResource.ts"

export class AdmitMountedSession extends Domain.Command("AdmitMountedSession", {
	input: {
		...admissionFields,
		automation_id: Schema.optionalKey(AutomationId),
		automation_run: Schema.optionalKey(WorkflowSessionLink),
		custom_tools: Schema.optionalKey(Schema.Literal("wait")),
		approvals: Schema.optionalKey(Schema.Literal("wait")),
		overrides: Schema.optionalKey(SessionOverridesText),
		resources: SessionResources,
		initial: Schema.Union([
			Schema.Struct({ type: Schema.Literal("idle") }),
			Schema.Struct({
				type: Schema.Literal("start"),
				content: UserMessageContent,
				incoming_event: Schema.optionalKey(IncomingAutomationEvent),
			}),
			Schema.Struct({ type: Schema.Literal("queue"), plan: InitialMessages }),
		]),
	},
	events: [SessionCreated, UserMessage, SessionStatusRunning],
	rejects: [
		...admissionRejections,
		FileNotFound,
		ArtifactNotFound,
		ArtifactVersionNotFound,
		MemoryStoreNotFound,
		MemoryStoreArchivedError,
	],
}) {}

export class AdmitMountedSessionDecision extends Domain.Decision(AdmitMountedSession, {
	reads: {
		session: Session,
		agent: Agent,
		environment: Environment,
		files: File,
		artifacts: Artifact,
		memoryStores: MemoryStore,
	},
	keyOf: (cmd) => ({
		session: cmd.session_id,
		agent: cmd.agent_id,
		environment: cmd.environment_id,
		...mountedKeys(cmd.resources),
	}),
	decide: ({ session, agent, environment, files, artifacts, memoryStores }, cmd) => {
		if (session.state._tag !== "Uninitialized") {
			return new SessionAlreadyExists({ session_id: session.id })
		}
		const pinned = cmd.agent_version ?? agent.state.version
		const refused = admissionRefusal(agent, environment, pinned, cmd, cmd.workspace_id)
		if (refused !== undefined) {
			return refused
		}
		const mountError = mountedRefusal(
			cmd.resources,
			files,
			artifacts,
			memoryStores,
			cmd.workspace_id,
		)
		if (mountError !== undefined) {
			return mountError
		}
		const created = session.record(
			new SessionCreated({
				workspace_id: cmd.workspace_id,
				agent_id: agent.id,
				agent_version: pinned,
				environment_id: environment.id,
				...(cmd.automation_id === undefined
					? {}
					: {
							automation_id: cmd.automation_id,
							unattended: {
								custom_tools: cmd.custom_tools ?? ("refuse" as const),
								...(cmd.approvals === undefined ? {} : { approvals: cmd.approvals }),
							},
						}),
				...(cmd.automation_run === undefined ? {} : { automation_run: cmd.automation_run }),
				title: cmd.title,
				...sessionModelSpendLimitOf(cmd),
				...sessionTagsOf(cmd),
				...sessionOverridesOf(cmd),
				mcp_server_credentials: cmd.mcp_server_credentials,
				...(cmd.machine_credentials === undefined
					? {}
					: { machine_credentials: cmd.machine_credentials }),
				resources: cmd.resources,
				...(cmd.initial.type === "queue" ? { initial_messages: cmd.initial.plan } : {}),
			}),
		)
		return cmd.initial.type === "start"
			? [
					created,
					...(cmd.initial.incoming_event === undefined
						? []
						: [session.record(incomingEventMessage(cmd.initial.incoming_event))]),
					session.record(
						new UserMessage({
							content: cmd.initial.content,
						}),
					),
					session.record(new SessionStatusRunning({ turn: 1 })),
				]
			: [created]
	},
	transitions: {
		EveryMountedFileIsReadyAndMatchesItsContent: ({ before, command }) => {
			const mounts = filesOf(command.resources)
			return (
				before.files.length === mounts.length &&
				before.files.every((file, index) => {
					const mount = mounts[index]
					return (
						mount !== undefined &&
						file.status === "ready" &&
						file.workspace_id === command.workspace_id &&
						file.size === mount.size &&
						file.sha256 === mount.sha256
					)
				})
			)
		},
		EveryMountedArtifactIsActiveAtThePinnedVersion: ({ before, command }) => {
			const mounts = artifactMounts(command.resources)
			return (
				before.artifacts.length === mounts.length &&
				before.artifacts.every((artifact, index) => {
					const mount = mounts[index]
					return (
						mount !== undefined &&
						artifact.status === "active" &&
						artifact.workspace_id === command.workspace_id &&
						mount.version >= 1 &&
						mount.version <= artifact.version
					)
				})
			)
		},
		EveryMountedMemoryStoreIsActive: ({ before, command }) =>
			before.memoryStores.length === memoryStoresOf(command.resources).length &&
			before.memoryStores.every(
				(store) => store.status === "active" && store.workspace_id === command.workspace_id,
			),
	},
}) {}
