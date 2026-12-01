import * as Schema from "effect/Schema"
import { messageContent, UserMessage } from "../Session/SendUserMessage.command.ts"

export const LinearIssueId = Schema.String.check(Schema.isMaxLength(36))

export const LinearIssueEvent = Schema.Literals(["Issue.create", "Issue.update"])

export const IncomingAutomationEvent = Schema.Struct({
	source: Schema.Literal("linear"),
	event: LinearIssueEvent,
	issue_id: LinearIssueId,
})
export type IncomingAutomationEvent = typeof IncomingAutomationEvent.Type

export const incomingEventMessage = (event: IncomingAutomationEvent): UserMessage =>
	new UserMessage({
		content: messageContent(
			`Linear webhook event: ${event.event}\nLinear issue ID: ${event.issue_id}`,
		),
	})
