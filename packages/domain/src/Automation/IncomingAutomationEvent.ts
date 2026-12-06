import * as Schema from "effect/Schema"
import { MAX_MESSAGE_TEXT_LENGTH } from "../Session/SessionTypes.ts"
import { messageContent, UserMessage } from "../Session/SendUserMessage.command.ts"
import type { UserMessageContent } from "../Session/SendUserMessage.command.ts"

export const LinearIssueId = Schema.String.check(Schema.isMaxLength(36))

export const LinearIssueEvent = Schema.Literals(["Issue.create", "Issue.update"])

export const GitHubTriggerEvent = Schema.Literals([
	"issues.opened",
	"issues.closed",
	"pull_request.opened",
	"pull_request.closed",
])
export const GitHubTriggerRepository = Schema.String.check(Schema.isMaxLength(140))
export const GitHubTriggerNumber = Schema.Int.check(
	Schema.isGreaterThanOrEqualTo(1),
	Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
)
export const NotionPageEvent = Schema.Literals(["page.created", "page.content_updated"])
export const NotionPageId = Schema.String.check(Schema.isMaxLength(36))

export const IncomingAutomationEvent = Schema.Union([
	Schema.Struct({
		source: Schema.Literal("linear"),
		event: LinearIssueEvent,
		issue_id: LinearIssueId,
	}),
	Schema.Struct({
		source: Schema.Literal("github"),
		event: GitHubTriggerEvent,
		repository: GitHubTriggerRepository,
		number: GitHubTriggerNumber,
	}),
	Schema.Struct({
		source: Schema.Literal("notion"),
		event: NotionPageEvent,
		page_id: NotionPageId,
	}),
])
export type IncomingAutomationEvent = typeof IncomingAutomationEvent.Type

const eventText = (event: IncomingAutomationEvent) => {
	switch (event.source) {
		case "linear":
			return `Linear webhook event: ${event.event}\nLinear issue ID: ${event.issue_id}`
		case "github": {
			const object = event.event.startsWith("issues.") ? "issue" : "pull request"
			return `GitHub webhook event: ${event.event}\nGitHub ${object}: ${event.repository}#${event.number}`
		}
		case "notion":
			return `Notion webhook event: ${event.event}\nNotion page ID: ${event.page_id}`
	}
}

export const incomingEventContent = (event: IncomingAutomationEvent): UserMessageContent =>
	messageContent(eventText(event).slice(0, MAX_MESSAGE_TEXT_LENGTH))

export const incomingEventMessage = (event: IncomingAutomationEvent): UserMessage =>
	new UserMessage({ content: incomingEventContent(event) })
