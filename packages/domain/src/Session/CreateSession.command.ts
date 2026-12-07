import * as Domain from "@alchemy.run/domain"
import { StoredAgentSkillsText } from "../Agent/AgentSkills.ts"
import { AutomationId, WorkflowSessionLink } from "../Automation/Automation.id.ts"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { McpServerCredentialsText } from "../Mcp/McpServers.ts"
import { EMPTY_RESOURCE_METADATA, StoredResourceMetadata } from "../ResourceMetadata.ts"
import { VaultId } from "../Vault/Vault.id.ts"
import { StoredWorkspaceId, WorkspaceId } from "../Workspaces/WorkspaceTypes.ts"
import { MAX_SESSION_VAULTS } from "@checkfu/sdk/Limits"
import { InitialMessages } from "./InitialMessages.ts"
import { MachineCredentialsText } from "./MachineCredentials.ts"
import { SessionId } from "./Session.id.ts"
import { SessionResources } from "./SessionResource.ts"
import { SessionOverridesText } from "./SessionRuntime.ts"
import { sessionModelSpendLimitFields } from "./MarkSessionModelSpendBlocked.command.ts"
import { PositiveInt, ResourceId, SessionTitle, Unattended } from "./SessionTypes.ts"

export const SessionVaultIds = Schema.Array(VaultId).check(Schema.isMaxLength(MAX_SESSION_VAULTS))

export const sessionTagFields = {
	vault_ids: SessionVaultIds.pipe(
		Schema.withDecodingDefaultKey(Effect.succeed([])),
		Schema.withConstructorDefault(Effect.succeed([])),
	),
	metadata: StoredResourceMetadata.pipe(
		Schema.withDecodingDefaultKey(Effect.succeed(EMPTY_RESOURCE_METADATA)),
	),
}

export const sessionTagsOf = (cmd: {
	readonly vault_ids: ReadonlyArray<VaultId>
	readonly metadata: string
}) => ({ vault_ids: cmd.vault_ids, metadata: cmd.metadata })

export class SessionCreated extends Domain.Event("session.created", {
	workspace_id: StoredWorkspaceId,
	agent_id: ResourceId,
	agent_version: PositiveInt,
	environment_id: ResourceId,
	automation_id: Schema.optionalKey(AutomationId),
	automation_run: Schema.optionalKey(WorkflowSessionLink),
	unattended: Schema.optionalKey(Unattended),
	title: Schema.NullOr(Schema.String),
	mcp_server_credentials: Schema.optionalKey(McpServerCredentialsText),
	machine_credentials: Schema.optionalKey(MachineCredentialsText),
	resources: SessionResources.pipe(Schema.withConstructorDefault(Effect.succeed([]))),
	agent_skills: Schema.optionalKey(StoredAgentSkillsText),
	initial_messages: Schema.optionalKey(InitialMessages),
	overrides: Schema.optionalKey(SessionOverridesText),
	vault_ids: sessionTagFields.vault_ids,
	metadata: sessionTagFields.metadata,
	...sessionModelSpendLimitFields,
}) {}

export const sessionOverridesOf = (cmd: { readonly overrides?: string }) =>
	cmd.overrides === undefined ? {} : { overrides: cmd.overrides }

export class SessionAlreadyExists extends Domain.Rejection(
	"SessionAlreadyExists",
	{ session_id: SessionId },
	{ httpApiStatus: 409, description: "A session with this id already exists." },
) {}

export class CreateSession extends Domain.Command("CreateSession", {
	input: {
		session_id: SessionId,
		workspace_id: Schema.optionalKey(WorkspaceId),
		agent_id: ResourceId,
		agent_version: PositiveInt,
		environment_id: ResourceId,
		title: Schema.NullOr(SessionTitle),
		...sessionModelSpendLimitFields,
		...sessionTagFields,
	},
	events: [SessionCreated],
	rejects: [SessionAlreadyExists],
}) {}
