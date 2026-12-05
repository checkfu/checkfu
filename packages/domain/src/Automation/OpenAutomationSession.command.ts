import * as Domain from "@alchemy.run/domain"
import { AutomationId, WorkflowSessionLink } from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"
import { IncomingAutomationEvent } from "./IncomingAutomationEvent.ts"
import { McpServerCredentialsText } from "../Mcp/McpServers.ts"
import { admissionFields, admissionRejections } from "../Session/AdmitSession.command.ts"
import { SessionCreated } from "../Session/CreateSession.command.ts"
import {
	SessionStatusRunning,
	UserMessage,
	UserMessageContent,
} from "../Session/SendUserMessage.command.ts"

export class OpenAutomationSession extends Domain.Command("OpenAutomationSession", {
	input: {
		...admissionFields,
		automation_id: Schema.optionalKey(AutomationId),
		automation_run: Schema.optionalKey(WorkflowSessionLink),
		content: UserMessageContent,
		incoming_event: Schema.optionalKey(IncomingAutomationEvent),
		mcp_server_credentials: Schema.optionalKey(McpServerCredentialsText),
	},
	events: [SessionCreated, UserMessage, SessionStatusRunning],
	rejects: admissionRejections,
}) {}
