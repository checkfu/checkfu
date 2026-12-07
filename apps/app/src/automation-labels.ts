import type { JsonAutomation } from "@checkfu/sdk/client"

export const messageOf = (automation: Pick<JsonAutomation, "initial_events">): string =>
	(automation.initial_events ?? [])
		.flatMap((event) => event.content)
		.map((block) => block.text)
		.join("\n")

export const cronExpressionDescription =
	"Use five fields for minutes or six with seconds first. For weekdays at 9 AM, use 0 9 * * 1-5."
