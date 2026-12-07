import * as Domain from "@alchemy.run/domain"
import { AutomationId, WorkflowSessionLink } from "./Automation.id.ts"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { McpServerCredentialsText } from "../Mcp/McpServers.ts"
import {
	admissionFields,
	admissionRejections,
	repositoryResources,
} from "../Session/AdmitSession.command.ts"
import { SessionCreated } from "../Session/CreateSession.command.ts"
import { SessionStatusRunning, UserMessage } from "../Session/SendUserMessage.command.ts"
import { MessageText } from "../Session/SessionTypes.ts"

export class OpenAutomationSession extends Domain.Command("OpenAutomationSession", {
	input: {
		...admissionFields,
		resources: repositoryResources
			.check(Schema.isMaxLength(0))
			.pipe(Schema.withConstructorDefault(Effect.succeed([]))),
		automation_id: Schema.optionalKey(AutomationId),
		automation_run: Schema.optionalKey(WorkflowSessionLink),
		text: MessageText,
		incoming_text: Schema.optionalKey(MessageText),
		mcp_server_credentials: Schema.optionalKey(McpServerCredentialsText),
	},
	events: [SessionCreated, UserMessage, SessionStatusRunning],
	rejects: admissionRejections,
}) {}
