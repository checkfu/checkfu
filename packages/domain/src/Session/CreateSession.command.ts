import * as Domain from "@alchemy.run/domain"
import { AutomationId, WorkflowSessionLink } from "../Automation/Automation.id.ts"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { McpServerCredentialsText } from "../Mcp/McpServers.ts"
import { InitialMessages } from "./InitialMessages.ts"
import { MachineCredentialsText } from "./MachineCredentials.ts"
import { SessionId } from "./Session.id.ts"
import { SessionResources } from "./SessionResource.ts"
import { sessionModelSpendLimitFields } from "./SetSessionModelSpendLimit.command.ts"
import { PositiveInt, ResourceId, SessionTitle, Unattended } from "./SessionTypes.ts"

export class SessionCreated extends Domain.Event("session.created", {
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
	initial_messages: Schema.optionalKey(InitialMessages),
	...sessionModelSpendLimitFields,
}) {}

export class SessionAlreadyExists extends Domain.Rejection(
	"SessionAlreadyExists",
	{ session_id: SessionId },
	{ httpApiStatus: 409, description: "A session with this id already exists." },
) {}

export class CreateSession extends Domain.Command("CreateSession", {
	input: {
		session_id: SessionId,
		agent_id: ResourceId,
		agent_version: PositiveInt,
		environment_id: ResourceId,
		title: Schema.NullOr(SessionTitle),
		...sessionModelSpendLimitFields,
	},
	events: [SessionCreated],
	rejects: [SessionAlreadyExists],
}) {}
