import * as Domain from "@alchemy.run/domain"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { AgentId } from "../Agent/Agent.id.ts"
import { AgentArchivedError } from "../Agent/AgentArchived.rejection.ts"
import { AgentNotFound } from "../Agent/AgentNotFound.rejection.ts"
import { EnvironmentArchivedError } from "../Environment/EnvironmentArchived.rejection.ts"
import { EnvironmentNotFound } from "../Environment/EnvironmentNotFound.rejection.ts"
import { SelfHostedSecretsUnavailable } from "../Environment/SelfHostedSecretsUnavailable.rejection.ts"
import { McpServerCredentialsText } from "../Mcp/McpServers.ts"
import { StoredWorkspaceId } from "../Workspaces/WorkspaceTypes.ts"
import { SessionAlreadyExists, SessionCreated, sessionTagFields } from "./CreateSession.command.ts"
import { InitialMessages } from "./InitialMessages.ts"
import { MachineCredentialsText } from "./MachineCredentials.ts"
import { SessionId } from "./Session.id.ts"
import { SessionResources } from "./SessionResource.ts"
import { sessionModelSpendLimitFields } from "./MarkSessionModelSpendBlocked.command.ts"
import { MAX_IDENTIFIER_LENGTH, PositiveInt, SessionTitle } from "./SessionTypes.ts"

export const BoundedAgentId = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(MAX_IDENTIFIER_LENGTH),
).pipe(Schema.brand("AgentId"))

export const BoundedEnvironmentId = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(MAX_IDENTIFIER_LENGTH),
).pipe(Schema.brand("EnvironmentId"))

export class AgentVersionNotFound extends Domain.Rejection(
	"AgentVersionNotFound",
	{
		agent_id: AgentId,
		version: PositiveInt,
	},
	{ httpApiStatus: 404, description: "Agent version not found." },
) {}

export const repositoryResources = SessionResources.check(
	Schema.makeFilter(
		(resources) => resources.every((resource) => resource.type === "github_repository"),
		{ expected: "resources other than repositories must use mounted session admission" },
	),
)

// The prover cannot read that a list of repositories fits SessionCreated's resources, so the
// proofs that admit a session take this as an opaque function.
export const admittedResources = (resources: SessionResources): SessionResources => resources

export const admissionFields = {
	session_id: SessionId,
	workspace_id: StoredWorkspaceId,
	agent_id: BoundedAgentId,
	agent_version: Schema.NullOr(PositiveInt),
	environment_id: BoundedEnvironmentId,
	title: Schema.NullOr(SessionTitle),
	...sessionModelSpendLimitFields,
	mcp_server_credentials: McpServerCredentialsText,
	machine_credentials: Schema.optionalKey(MachineCredentialsText),
	resources: repositoryResources.pipe(Schema.withConstructorDefault(Effect.succeed([]))),
	repository_tokens: Schema.optionalKey(Schema.Literal(true)),
	...sessionTagFields,
}

export const repositoryTokensOf = (
	resources: ReadonlyArray<{ readonly type: string; readonly requires_token?: true }>,
): { readonly repository_tokens?: true } =>
	resources.some(
		(resource) => resource.type === "github_repository" && resource.requires_token === true,
	)
		? { repository_tokens: true }
		: {}
export const admissionRejections = [
	AgentNotFound,
	AgentArchivedError,
	AgentVersionNotFound,
	EnvironmentNotFound,
	EnvironmentArchivedError,
	SelfHostedSecretsUnavailable,
	SessionAlreadyExists,
] as const

const admission = {
	input: admissionFields,
	events: [SessionCreated],
	rejects: admissionRejections,
	reply: {
		agent_version: PositiveInt,
	},
}
export class AdmitSession extends Domain.Command("AdmitSession", admission) {}

export class AdmitSessionWithMessages extends Domain.Command("AdmitSessionWithMessages", {
	...admission,
	input: { ...admission.input, initial_messages: InitialMessages },
}) {}
